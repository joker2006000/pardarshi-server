const db = require('../config/db');
const documentProcessor = require('../utils/documentProcessor');
const aiService = require('./ai.service');
const anomalyVerificationEnabled = require('../config/anomalyVerification');

const editorSoftwarePattern = /(photoshop|canva|snapseed|lightroom|picsart|gimp|facetune|pixlr|photopea)/i;

const getS3Key = (fileUrl) => {
    const parsedUrl = new URL(fileUrl);
    const key = decodeURIComponent(parsedUrl.pathname.replace(/^\/+/, ''));
    if (!key) throw new Error('Delivery proof has no S3 object key');
    return key;
};

const parseJson = (value) => {
    if (!value) return {};
    if (typeof value === 'object') return value;
    try {
        return JSON.parse(value);
    } catch (error) {
        return {};
    }
};

const emitVerificationResult = ({
    io,
    organizationId,
    projectId,
    expenseId,
    deliveryId,
    guestToken,
    status,
    message
}) => {
    if (!io) return;

    const payload = {
        expenseId,
        deliveryId,
        organizationId,
        projectId,
        proofType: 'delivery',
        status,
        message
    };

    io.to(`expense_${expenseId}`).emit('verification_result', payload);
    io.to(`organization_${organizationId}`).emit('verification_result', payload);
    if (projectId) io.to(`project_${projectId}`).emit('verification_result', payload);
    if (guestToken) io.to(`guest_${guestToken}`).emit('verification_result', payload);
};

const queueVerificationNotification = async ({
    organizationId,
    projectId,
    guestToken,
    title,
    body
}) => {
    const [[organization]] = await db.query(
        `SELECT slug FROM organizations WHERE organization_id = ?`,
        [organizationId]
    );
    const pushUrl = projectId
        ? `/project?org=${organization?.slug || ''}`
        : `/org?org=${organization?.slug || ''}`;

    await db.query(
        `INSERT INTO notification_queue
         (organization_id, guest_token, title, body, url, status)
         VALUES (?, ?, ?, ?, ?, 'pending')`,
        [organizationId, guestToken || null, title, body, pushUrl]
    );
};

const addReason = (reasons, code) => {
    if (!reasons.includes(code)) reasons.push(code);
};

exports.runDeliveryVerification = async ({
    expenseId,
    deliveryId,
    organizationId,
    projectId,
    primaryFile,
    title,
    description,
    guestToken,
    io
}) => {
    let connection;
    const log = (step, details = {}) => {
        console.info(`[Delivery Verification][expense ${expenseId}][proof ${deliveryId}] ${step}`, details);
    };

    try {
        if (!anomalyVerificationEnabled) {
            log('Skipping delivery anomaly checks; anomaly verification is disabled');
            return;
        }

        log('Started', {
            organizationId,
            projectId,
            fileUrl: primaryFile.location
        });
        log('Processing delivery photo and EXIF metadata');
        const photoData = await documentProcessor.processDocument(primaryFile.key);
        const hasCoordinates =
            Number.isFinite(photoData.latitude) &&
            Number.isFinite(photoData.longitude) &&
            photoData.latitude >= -90 && photoData.latitude <= 90 &&
            photoData.longitude >= -180 && photoData.longitude <= 180;
        log('Delivery photo metadata extracted', {
            fileHash: photoData.fileHash,
            latitude: hasCoordinates ? photoData.latitude : null,
            longitude: hasCoordinates ? photoData.longitude : null,
            software: photoData.software,
            hasCoordinates
        });

        let mapsLocation = {
            status: 'NO_RESULTS',
            maps_location_found: false,
            maps_match_reason: 'Photo GPS coordinates are unavailable.',
            matched_place_name: '',
            matched_place_address: '',
            google_maps_sources: []
        };
        if (hasCoordinates) {
            log('Reverse-geocoding delivery photo GPS coordinates');
            mapsLocation = await aiService.searchMapLocationByCoordinates({
                latitude: photoData.latitude,
                longitude: photoData.longitude
            });
            log('Delivery photo Maps lookup completed', {
                status: mapsLocation.status,
                locationFound: mapsLocation.maps_location_found,
                placeName: mapsLocation.matched_place_name,
                placeAddress: mapsLocation.matched_place_address,
                sourceCount: mapsLocation.google_maps_sources.length
            });
        } else {
            log('Skipping Maps lookup because valid photo GPS coordinates are unavailable');
        }

        log('Confirming delivery proof still exists');
        const [existingProofs] = await db.query(
            `SELECT delivery_id FROM delivery_proofs WHERE delivery_id = ? AND expense_id = ?`,
            [deliveryId, expenseId]
        );
        if (existingProofs.length === 0) {
            throw new Error(`Delivery proof ${deliveryId} no longer exists for expense ${expenseId}`);
        }
        await db.query(
            `UPDATE delivery_proofs SET latitude = ?, longitude = ?
             WHERE delivery_id = ? AND expense_id = ?`,
            [hasCoordinates ? photoData.latitude : null, hasCoordinates ? photoData.longitude : null, deliveryId, expenseId]
        );
        log('Delivery photo GPS coordinates saved');

        log('Loading related invoice and saved OCR/Maps details');
        const [billRows] = await db.query(
            `SELECT d.file_url, d.file_type, v.information,
                    (SELECT ad.proof_details
                     FROM anomaly_detections ad
                     WHERE ad.proof_url = d.file_url AND ad.proof_details IS NOT NULL
                     ORDER BY ad.created_at DESC
                     LIMIT 1) AS anomaly_information
             FROM expense_documents d
             LEFT JOIN verified_proofs_data v ON v.document_id = d.document_id
             WHERE d.expense_id = ?
             ORDER BY d.uploaded_at DESC, v.created_at DESC
             LIMIT 1`,
            [expenseId]
        );

        let receiptBuffer = null;
        let receiptMimeType = null;
        let receiptLineItems = [];
        let receiptData = null;
        let invoiceMapDetails = null;
        if (billRows.length > 0) {
            const bill = billRows[0];
            const billData = parseJson(bill.information || bill.anomaly_information);
            receiptData = billData;
            receiptLineItems = Array.isArray(billData.line_items) ? billData.line_items : [];
            invoiceMapDetails = {
                vendor_name: billData.vendor_name || '',
                vendor_street: billData.vendor_street || '',
                vendor_city: billData.vendor_city || '',
                vendor_district: billData.vendor_district || '',
                vendor_state: billData.vendor_state || '',
                vendor_pincode: billData.vendor_pincode || '',
                maps_vendor_found: billData.maps_vendor_found === true,
                maps_address_match: billData.maps_address_match === true,
                maps_evidence_verified: billData.maps_evidence_verified === true,
                maps_match_reason: billData.maps_match_reason || '',
                maps_evidence_match: billData.maps_evidence_match || null,
                vendor_search_query: billData.vendor_search_query || '',
                places_api_status: billData.places_api_status || '',
                places_api_error: billData.places_api_error || '',
                places_api_result: billData.places_api_result || null,
                google_maps_sources: Array.isArray(billData.google_maps_sources)
                    ? billData.google_maps_sources
                    : []
            };
            receiptMimeType = bill.file_type || 'application/octet-stream';
            receiptBuffer = (await documentProcessor.processDocument(getS3Key(bill.file_url))).buffer;
            log('Related invoice loaded', {
                fileUrl: bill.file_url,
                lineItemCount: receiptLineItems.length,
                mapSourceCount: invoiceMapDetails.google_maps_sources.length
            });
        } else {
            log('No related invoice found for delivery comparison');
        }

        log('Extracting visible delivery-photo text and address');
        const photoTextExtraction = await aiService.extractDeliveryPhotoText({
            deliveryBuffer: photoData.buffer,
            deliveryMimeType: primaryFile.mimetype
        });
        log('Delivery-photo text extraction completed', {
            addressText: photoTextExtraction.delivery_address_text,
            printedCoordinates: photoTextExtraction.printed_coordinates,
            visibleTextLength: (photoTextExtraction.visible_text || '').length
        });

        log('Verifying printed and GPS-resolved addresses with Places Text Search');
        const [printedAddressPlacesResult, gpsAddressPlacesResult] = await Promise.all([
            aiService.searchDeliveryLocationByText({
                textQuery: photoTextExtraction.delivery_address_text || ''
            }),
            aiService.searchDeliveryLocationByText({
                textQuery: mapsLocation.maps_location_found
                    ? mapsLocation.matched_place_address
                    : ''
            })
        ]);
        log('Delivery address Places lookups completed', {
            printedAddressStatus: printedAddressPlacesResult.status,
            printedAddressError: printedAddressPlacesResult.error,
            gpsAddressStatus: gpsAddressPlacesResult.status,
            gpsAddressError: gpsAddressPlacesResult.error
        });

        log('Starting delivery photo and invoice comparison');
        const aiResult = await aiService.analyzeDeliveryPhoto({
            deliveryBuffer: photoData.buffer,
            deliveryMimeType: primaryFile.mimetype,
            receiptBuffer,
            receiptMimeType,
            receiptLineItems,
            receiptData,
            photoTextExtraction,
            deliveryCoordinates: hasCoordinates ? {
                latitude: photoData.latitude,
                longitude: photoData.longitude
            } : null,
            mapsLocation,
            printedAddressPlacesResult,
            gpsAddressPlacesResult,
            expectedTitle: title,
            expectedDescription: description
        });
        log('Delivery photo AI analysis completed', {
            assessment: aiResult.assessment,
            itemsMatch: aiResult.items_match,
            visibleTampering: aiResult.visible_tampering,
            addressText: aiResult.delivery_address_text,
            addressMatch: aiResult.delivery_address_match
        });

        const hasPrintedCoordinates = Boolean(
            String(photoTextExtraction.printed_coordinates || '').trim()
        );
        const hasAddressText = Boolean(
            String(photoTextExtraction.delivery_address_text || aiResult.delivery_address_text || '').trim()
        );
        const hasMapLocation = mapsLocation.maps_location_found === true ||
            printedAddressPlacesResult.status === 'OK' ||
            gpsAddressPlacesResult.status === 'OK';
        const hasLocationEvidence = hasCoordinates ||
            hasPrintedCoordinates ||
            hasAddressText ||
            hasMapLocation;

        const analysis = {
            ...aiResult,
            delivery_address_text: photoTextExtraction.delivery_address_text || '',
            delivery_text_extraction: photoTextExtraction,
            comparison_available: billRows.length > 0,
            invoice_data: receiptData,
            invoice_line_items: receiptLineItems,
            invoice_map_details: invoiceMapDetails,
            delivery_metadata: {
                latitude: hasCoordinates ? photoData.latitude : null,
                longitude: hasCoordinates ? photoData.longitude : null,
                software: photoData.software,
                file_hash: photoData.fileHash,
                maps_location: mapsLocation,
                printed_address_places_search: printedAddressPlacesResult,
                gps_address_places_search: gpsAddressPlacesResult
            }
        };
        const anomalyTypes = [];

        if (!hasLocationEvidence) addReason(anomalyTypes, 'DELIVERY_LOCATION_MISSING');
        if (photoData.software && editorSoftwarePattern.test(photoData.software)) {
            addReason(anomalyTypes, 'DELIVERY_EDITING_SOFTWARE');
        }
        if (billRows.length === 0) addReason(anomalyTypes, 'DELIVERY_BILL_UNAVAILABLE');
        if (aiResult.items_match === 'no' || aiResult.assessment === 'mismatch') {
            addReason(anomalyTypes, 'DELIVERY_PHOTO_MISMATCH');
        } else if (aiResult.items_match !== 'yes' || aiResult.assessment !== 'consistent') {
            addReason(anomalyTypes, 'DELIVERY_AI_REVIEW_REQUIRED');
        }
        if (aiResult.visible_tampering) addReason(anomalyTypes, 'DELIVERY_AI_EDITING_SUSPECTED');
        if (aiResult.delivery_address_match === 'mismatch') {
            addReason(anomalyTypes, 'DELIVERY_LOCATION_ADDRESS_MISMATCH');
        }

        analysis.verification_outcome = anomalyTypes.length > 0 ? 'review_required' : 'verified';
        analysis.verification_anomaly_types = anomalyTypes;
        analysis.verification_checks = {
            gps_coordinates_available: hasCoordinates,
            location_evidence_available: hasLocationEvidence,
            printed_coordinates_available: hasPrintedCoordinates,
            address_text_available: hasAddressText,
            map_location_found: hasMapLocation,
            bill_available: billRows.length > 0,
            items_match: aiResult.items_match,
            assessment: aiResult.assessment,
            visible_tampering: aiResult.visible_tampering,
            delivery_address_match: aiResult.delivery_address_match,
            gps_location_status: mapsLocation.status,
            printed_address_places_status: printedAddressPlacesResult.status,
            gps_address_places_status: gpsAddressPlacesResult.status
        };
        log('Generating final delivery verification summary');
        const summaryResult = await aiService.generateFinalVerificationSummary({
            proofType: 'delivery photo',
            outcome: analysis.verification_outcome,
            anomalyTypes,
            verificationData: analysis,
            fallbackSummary: aiResult.marathi_analysis
        });
        analysis.final_verification_summary = summaryResult.summary;
        analysis.final_verification_summary_word_count = summaryResult.word_count;
        analysis.final_verification_summary_status = summaryResult.status;
        const proofDetails = JSON.stringify(analysis);

        log('Delivery verification checks completed', {
            anomalyTypes,
            mapsLocationFound: mapsLocation.maps_location_found,
            invoiceMapSourceCount: invoiceMapDetails ? invoiceMapDetails.google_maps_sources.length : 0
        });
        connection = await db.getConnection();
        log('Saving delivery verification results', {
            result: anomalyTypes.length > 0 ? 'anomalies' : 'verified',
            anomalyCount: anomalyTypes.length
        });
        await connection.beginTransaction();
        const [proofRows] = await connection.query(
            `SELECT delivery_id FROM delivery_proofs WHERE delivery_id = ? AND expense_id = ?`,
            [deliveryId, expenseId]
        );
        if (proofRows.length === 0) {
            throw new Error(`Delivery proof ${deliveryId} no longer exists for expense ${expenseId}`);
        }

        if (anomalyTypes.length > 0) {
            for (const anomalyType of anomalyTypes) {
                await connection.query(
                    `INSERT INTO anomaly_detections
                     (organization_id, project_id, expense_id, proof_type, delivery_id, proof_url,
                      anomaly_text, proof_details, verification_status, alert_message_status)
                     VALUES (?, ?, ?, 'delivery_proof', ?, ?, ?, ?, 'pending', 'pending')`,
                    [organizationId, projectId, expenseId, deliveryId, primaryFile.location, anomalyType, proofDetails]
                );
            }
        } else {
            await connection.query(
                `INSERT INTO verified_delivery_data
                 (organization_id, project_id, expense_id, delivery_id, ai_analysis)
                 VALUES (?, ?, ?, ?, ?)`,
                [organizationId, projectId, expenseId, deliveryId, proofDetails]
            );
        }
        await connection.commit();
        log('Delivery verification results saved');
        await queueVerificationNotification({
            organizationId,
            projectId,
            guestToken,
            title: anomalyTypes.length > 0 ? 'Verification Failed' : 'Verification Complete',
            body: anomalyTypes.length > 0
                ? 'The document or picture you uploaded did not pass verification.'
                : 'The document or picture you uploaded passed verification.'
        });
        emitVerificationResult({
            io,
            organizationId,
            projectId,
            expenseId,
            deliveryId,
            guestToken,
            status: anomalyTypes.length > 0 ? 'failed' : 'completed',
            message: anomalyTypes.length > 0
                ? 'The document or picture you uploaded did not pass verification.'
                : 'The document or picture you uploaded passed verification.'
        });
    } catch (error) {
        if (connection) await connection.rollback();
        console.error(`[Delivery Verification][expense ${expenseId}][proof ${deliveryId}] Verification failed`, error);
        await queueVerificationNotification({
            organizationId,
            projectId,
            guestToken,
            title: 'Verification Failed',
            body: 'The document or picture could not be verified.'
        }).catch(notificationError => {
            console.error(`[Delivery Verification][expense ${expenseId}][proof ${deliveryId}] Failed to queue notification`, notificationError);
        });
        emitVerificationResult({
            io,
            organizationId,
            projectId,
            expenseId,
            deliveryId,
            guestToken,
            status: 'error',
            message: 'The document or picture could not be verified.'
        });
    } finally {
        if (connection) connection.release();
        log('Finished');
    }
};
