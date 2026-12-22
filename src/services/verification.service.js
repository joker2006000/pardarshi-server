const db = require('../config/db');
const documentProcessor = require('../utils/documentProcessor');
const aiService = require('./ai.service');
const exifCheck = require('./exifCheck');
const pixelForensics = require('./pixelForensics');
const anomalyVerificationEnabled = require('../config/anomalyVerification');

const emitVerificationResult = ({
    io,
    organizationId,
    projectId,
    expenseId,
    guestToken,
    status,
    proofType = 'document',
    message
}) => {
    if (!io) return;

    const payload = {
        expenseId,
        organizationId,
        projectId,
        proofType,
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
    expenseId,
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

const normalizeAddressPart = (value) => String(value || '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[\s,./#()\-]+/g, ' ')
    .trim();

const findCitedAddressMatch = (aiResult) => {
    const placesResult = aiResult.places_api_result;
    if (placesResult) {
        const placeName = normalizeAddressPart(placesResult.displayName);
        const placeAddress = normalizeAddressPart(placesResult.formattedAddress);
        const placeUrl = String(placesResult.googleMapsUri || '').trim();
        if (!placeName || !placeAddress || !placeUrl) return null;

        return (aiResult.google_maps_sources || []).find(source =>
            normalizeAddressPart(source.name) === placeName &&
            normalizeAddressPart(source.address) === placeAddress &&
            String(source.url || '').trim() === placeUrl
        ) || null;
    }

    const placeName = normalizeAddressPart(aiResult.matched_place_name);
    const vendorName = normalizeAddressPart(aiResult.vendor_name);
    const addressParts = [
        aiResult.vendor_street,
        aiResult.vendor_city,
        aiResult.vendor_district,
        aiResult.vendor_state,
        aiResult.vendor_pincode
    ].map(normalizeAddressPart).filter(Boolean);

    if (!placeName || !vendorName || addressParts.length === 0) return null;

    return (aiResult.google_maps_sources || []).find(source => {
        const sourceName = normalizeAddressPart(source.name);
        const sourceAddress = normalizeAddressPart(source.address);
        const vendorNameMatchesPlace =
            sourceName.includes(vendorName) || vendorName.includes(sourceName);
        return sourceName === placeName &&
            vendorNameMatchesPlace &&
            Boolean(source.url || source.place_id) &&
            Boolean(sourceAddress) &&
            addressParts.every(part => sourceAddress.includes(part));
    }) || null;
};

exports.runDocumentVerification = async ({
    expenseId, organizationId, projectId, primaryFile,
    claimedAmount, title, description, createdBy, guestToken, io
}) => {
    let asyncDb;
    const log = (step, details = {}) => {
        console.info(`[Receipt Verification][expense ${expenseId}] ${step}`, details);
    };

    try {
        log('Started', {
            organizationId,
            projectId,
            fileUrl: primaryFile.location,
            createdBy
        });
        log('Acquiring database connection');
        asyncDb = await db.getConnection();
        log('Database connection acquired');

        log('Processing invoice file metadata');
        const docData = await documentProcessor.processDocument(primaryFile.key);
        log('Invoice file metadata extracted', {
            fileHash: docData.fileHash,
            latitude: docData.latitude,
            longitude: docData.longitude,
            software: docData.software,
            isForged: docData.isForged
        });

        if (!anomalyVerificationEnabled) {
            log('Skipping all receipt anomaly checks; anomaly verification is disabled');
            await asyncDb.query(
                `UPDATE expense_documents
                 SET file_hash = ?, delivery_latitude = ?, delivery_longitude = ?
                 WHERE file_url = ?`,
                [docData.fileHash, docData.latitude, docData.longitude, primaryFile.location]
            );
            const bypassProofDetails = JSON.stringify({
                verification_outcome: 'skipped',
                verification_checks_skipped: true,
                verification_anomaly_types: [],
                verification_checks: {
                    anomaly_verification_enabled: false,
                    checks_skipped: true
                },
                receipt_metadata: {
                    file_hash: docData.fileHash,
                    latitude: docData.latitude,
                    longitude: docData.longitude,
                    software: docData.software
                }
            });
            await asyncDb.query(
                `UPDATE expenses SET status = 'approved' WHERE expense_id = ?`,
                [expenseId]
            );
            await asyncDb.query(
                `INSERT INTO verified_proofs_data (organization_id, project_id, expense_id, document_id, information)
                 VALUES (?, ?, ?, (SELECT document_id FROM expense_documents WHERE file_url = ? LIMIT 1), ?)`,
                [organizationId, projectId, expenseId, primaryFile.location, bypassProofDetails]
            );
            await queueVerificationNotification({
                organizationId, projectId, expenseId, guestToken,
                title: 'Verification Bypassed',
                body: 'Anomaly verification is disabled. The expense was approved without automated checks.'
            });
            emitVerificationResult({
                io, organizationId, projectId, expenseId, guestToken,
                status: 'completed',
                proofType: 'document',
                message: 'Anomaly verification is disabled. The expense was approved without automated checks.'
            });
            return;
        }

        log('Checking for duplicate receipt');
        const [dupCheck] = await asyncDb.query(
            `SELECT document_id FROM expense_documents WHERE file_hash = ?`,
            [docData.fileHash]
        );
        if (dupCheck.length > 0) {
            log('Duplicate receipt detected; skipping remaining checks', {
                existingDocumentId: dupCheck[0].document_id
            });
            const duplicateDetails = {
                verification_outcome: 'failed',
                verification_anomaly_types: ['DUPLICATE_RECEIPT'],
                verification_checks: {
                    duplicate_receipt: true,
                    existing_document_id: dupCheck[0].document_id
                },
                receipt_metadata: {
                    file_hash: docData.fileHash,
                    latitude: docData.latitude,
                    longitude: docData.longitude,
                    software: docData.software
                }
            };
            const duplicateSummary = await aiService.generateFinalVerificationSummary({
                proofType: 'invoice/receipt',
                outcome: 'failed',
                anomalyTypes: ['DUPLICATE_RECEIPT'],
                verificationData: duplicateDetails,
                fallbackSummary: 'ही पावती आधी वापरलेल्या दस्तऐवजाशी जुळली. डुप्लिकेट तपासणीत आढळल्यामुळे OCR, विक्रेता आणि रक्कम तपासण्या पुढे चालवल्या नाहीत. नोंदवलेला हॅश आणि आधीच्या दस्तऐवजाचा संदर्भ पुराव्यात जतन केला आहे. त्यामुळे ही पावती स्वतंत्र खर्चाचा पुरावा म्हणून स्वीकारलेली नाही. इतर पडताळणी निष्कर्ष उपलब्ध नाहीत.'
            });
            duplicateDetails.final_verification_summary = duplicateSummary.summary;
            duplicateDetails.final_verification_summary_word_count = duplicateSummary.word_count;
            duplicateDetails.final_verification_summary_status = duplicateSummary.status;
            const duplicateProofDetails = JSON.stringify(duplicateDetails);
            await asyncDb.query(
                `INSERT INTO anomaly_detections (
                    organization_id, project_id, expense_id, document_id, proof_type,
                    proof_url, anomaly_text, proof_details, verification_status, alert_message_status
                 )
                 VALUES (
                    ?, ?, ?, (SELECT document_id FROM expense_documents WHERE file_url = ? LIMIT 1),
                    'expense_document', ?, 'DUPLICATE_RECEIPT', ?, 'pending', 'pending'
                 )`,
                [organizationId, projectId, expenseId, primaryFile.location, primaryFile.location, duplicateProofDetails]
            );
            await asyncDb.query(
                `UPDATE expenses SET status = 'pending' WHERE expense_id = ?`,
                [expenseId]
            );
            log('Duplicate receipt anomaly saved');
            await queueVerificationNotification({
                organizationId, projectId, expenseId, guestToken,
                title: 'Verification Failed',
                body: 'The document or picture you uploaded did not pass verification.'
            });
            emitVerificationResult({
                io, organizationId, projectId, expenseId, guestToken,
                status: 'failed',
                proofType: 'document',
                message: 'The document or picture you uploaded did not pass verification.'
            });
            return;
        }
        log('No duplicate receipt found');

        const jpegSignature = docData.buffer.length >= 3 &&
            docData.buffer[0] === 0xff &&
            docData.buffer[1] === 0xd8 &&
            docData.buffer[2] === 0xff;
        const declaredMime = String(primaryFile.mimetype || '').toLowerCase();
        const isJpegInvoice = jpegSignature &&
            (!declaredMime || /^image\/(?:jpeg|jpg)$/i.test(declaredMime));
        const imageForensics = {
            status: isJpegInvoice ? 'completed' : 'skipped',
            reason: isJpegInvoice ? '' : 'Forensics runs only on JPEG invoices.',
            exif: null,
            pixel: null
        };
        if (isJpegInvoice) {
            log('Running invoice EXIF and pixel forensics');
            try {
                imageForensics.exif = await exifCheck.checkExif(docData.buffer);
            } catch (error) {
                imageForensics.exif = { status: 'error', error: error.message };
                imageForensics.status = 'error';
                log('Invoice EXIF forensics failed', { error: error.message });
            }
            try {
                imageForensics.pixel = await pixelForensics.analyzeJpeg(docData.buffer);
            } catch (error) {
                imageForensics.pixel = { status: 'error', error: error.message };
                imageForensics.status = 'error';
                log('Invoice pixel forensics failed', { error: error.message });
            }
        } else {
            log('Skipping invoice forensics for non-JPEG file', {
                mimeType: primaryFile.mimetype || ''
            });
        }

        const metadataEditingDetected =
            imageForensics.exif?.known_editing_software?.length > 0 ||
            imageForensics.exif?.date_time_mismatch === true;
        const pixelEditingDetected = imageForensics.pixel?.suspicious === true;
        const forensicEditingDetected =
            docData.isForged || metadataEditingDetected || pixelEditingDetected;
        const forensicProcessingFailed = imageForensics.status === 'error';
        log('Invoice forensics completed', {
            status: imageForensics.status,
            knownEditingSoftware: imageForensics.exif?.known_editing_software || [],
            dateTimeMismatch: imageForensics.exif?.date_time_mismatch ?? null,
            missingCameraExifWeakSignal: imageForensics.exif?.missing_camera_exif || false,
            pixelIndicators: imageForensics.pixel?.indicators || [],
            forensicEditingDetected,
            forensicProcessingFailed
        });

        log('Saving invoice hash and EXIF coordinates');
        await asyncDb.query(
            `UPDATE expense_documents SET file_hash = ?, delivery_latitude = ?, delivery_longitude = ? WHERE file_url = ?`,
            [docData.fileHash, docData.latitude, docData.longitude, primaryFile.location]
        );
        log('Invoice hash and EXIF coordinates saved');

        if (forensicEditingDetected) {
            log('Invoice editing evidence detected; saving forgery anomaly', {
                software: docData.software,
                knownEditingSoftware: imageForensics.exif?.known_editing_software || [],
                pixelIndicators: imageForensics.pixel?.indicators || []
            });
            await asyncDb.query(
                `INSERT INTO anomaly_detections (
                    organization_id, project_id, expense_id, document_id, proof_type,
                    proof_url, anomaly_text, verification_status, alert_message_status
                 ) VALUES (
                    ?, ?, ?, (SELECT document_id FROM expense_documents WHERE file_url = ? LIMIT 1),
                    'expense_document', ?, 'FORGERY_DETECTED', 'pending', 'pending'
                 )`,
                [organizationId, projectId, expenseId, primaryFile.location, primaryFile.location]
            );
        } else {
            log('No known editing software detected');
        }

        log('Starting invoice OCR and Google Maps vendor lookup');
        const aiResult = await aiService.analyzeReceipt(
            docData.buffer,
            primaryFile.mimetype,
            title,
            description,
            imageForensics
        );
        log('Invoice OCR and Maps lookup completed', {
            vendorName: aiResult.vendor_name,
            vendorAddress: aiResult.matched_place_address,
            calculationStatus: aiResult.calculation_check?.status || 'unavailable',
            placesApiStatus: aiResult.places_api_status,
            placesApiError: aiResult.places_api_error,
            mapsVendorFoundByAi: aiResult.maps_vendor_found,
            mapsAddressMatchByAi: aiResult.maps_address_match,
            mapsSourceCount: (aiResult.google_maps_sources || []).length
        });

        const citedAddressMatch = findCitedAddressMatch(aiResult);
        const mapEvidenceVerified = Boolean(citedAddressMatch);
        const verifiedMapsVendorFound = aiResult.maps_vendor_found === true && mapEvidenceVerified;
        const verifiedMapsAddressMatch =
            aiResult.maps_address_match === true && mapEvidenceVerified;
        log('Validated Maps citation against extracted invoice address', {
            sourceEvidenceVerified: mapEvidenceVerified,
            citedPlaceName: citedAddressMatch ? citedAddressMatch.name : null,
            citedPlaceAddress: citedAddressMatch ? citedAddressMatch.address : null,
            mapsVendorFound: verifiedMapsVendorFound,
            mapsAddressMatch: verifiedMapsAddressMatch
        });

        const parsedClaimedAmount = parseFloat(claimedAmount);
        const extractedAmount = parseFloat(aiResult.total_amount || 0);
        const claimedAmountAvailable = Number.isFinite(parsedClaimedAmount);
        const extractedAmountAvailable = Number.isFinite(extractedAmount) &&
            aiResult.total_amount !== null &&
            aiResult.total_amount !== '';
        const amountMismatch = !claimedAmountAvailable ||
            !extractedAmountAvailable ||
            Math.abs(parsedClaimedAmount - extractedAmount) > 1.0;
        const proofResult = {
            ...aiResult,
            maps_ai_vendor_found: aiResult.maps_vendor_found === true,
            maps_ai_address_match: aiResult.maps_address_match === true,
            maps_vendor_found: verifiedMapsVendorFound,
            maps_address_match: verifiedMapsAddressMatch,
            maps_evidence_verified: mapEvidenceVerified,
            maps_evidence_match: citedAddressMatch ? {
                name: citedAddressMatch.name,
                address: citedAddressMatch.address,
                url: citedAddressMatch.url,
                place_id: citedAddressMatch.place_id,
                business_status: aiResult.places_api_result?.businessStatus || '',
                types: aiResult.places_api_result?.types || [],
                user_rating_count: aiResult.places_api_result?.userRatingCount ?? null
            } : null,
            receipt_metadata: {
                file_hash: docData.fileHash,
                latitude: docData.latitude,
                longitude: docData.longitude,
                software: docData.software
            },
            image_forensics: imageForensics,
            verification_checks: {
                claimed_amount: parsedClaimedAmount,
                extracted_amount: extractedAmount,
                amount_match: Number.isFinite(parsedClaimedAmount) && Number.isFinite(extractedAmount)
                    ? !amountMismatch
                    : null,
                context_match: typeof aiResult.context_match === 'boolean'
                    ? aiResult.context_match
                    : null,
                maps_vendor_found: verifiedMapsVendorFound,
                maps_address_match: verifiedMapsAddressMatch,
                places_api_status: aiResult.places_api_status || 'unknown',
                forgery_detected: forensicEditingDetected,
                forensic_processing_failed: forensicProcessingFailed,
                calculation_status: aiResult.calculation_check?.status || 'unavailable'
            }
        };
        const anomalyTypes = forensicEditingDetected ? ['FORGERY_DETECTED'] : [];
        let hasAnomaly = false;
        if (forensicProcessingFailed) {
            hasAnomaly = true;
            anomalyTypes.push('INVOICE_FORENSICS_REVIEW_REQUIRED');
        }

        log('Checking claimed amount against OCR amount', {
            claimedAmount: parsedClaimedAmount,
            extractedAmount
        });
        if (amountMismatch) {
            hasAnomaly = true;
            anomalyTypes.push('PRICE_MISMATCH');
            log('Price mismatch detected');
        } else {
            log('Claimed amount matches OCR amount within tolerance');
        }

        const calculationCheck = aiResult.calculation_check || {};
        const calculationMismatch = calculationCheck.status === 'mismatch' ||
            calculationCheck.amount_in_words_match === 'mismatch';
        const calculationNeedsReview = calculationCheck.status === 'review_required' ||
            calculationCheck.amount_in_words_match === 'unclear' ||
            !calculationCheck.status;
        log('Checking invoice arithmetic and amount-in-words consistency', {
            status: calculationCheck.status || 'unavailable',
            reportedTotal: calculationCheck.reported_total || '',
            calculatedTotal: calculationCheck.calculated_total || '',
            amountInWordsMatch: calculationCheck.amount_in_words_match || 'unavailable',
            details: calculationCheck.details || ''
        });
        if (calculationMismatch) {
            hasAnomaly = true;
            anomalyTypes.push('CALCULATION_ERROR');
            log('Invoice calculation mismatch detected');
        } else if (calculationNeedsReview) {
            hasAnomaly = true;
            anomalyTypes.push('CALCULATION_REVIEW_REQUIRED');
            log('Invoice arithmetic could not be fully verified');
        }

        log('Checking expense context against receipt items', {
            contextMatch: aiResult.context_match
        });
        if (aiResult.context_match === false) {
            hasAnomaly = true;
            anomalyTypes.push('CONTEXT_MISMATCH');
            log('Context mismatch detected');
        }

        log('Checking cited vendor match', { mapsVendorFound: verifiedMapsVendorFound });
        if (verifiedMapsVendorFound === false) {
            hasAnomaly = true;
            anomalyTypes.push('FAKE_VENDOR_DETECTED');
            log('Vendor mismatch detected');
        }

        log('Checking cited address match', { mapsAddressMatch: verifiedMapsAddressMatch });
        if (verifiedMapsAddressMatch === false) {
            hasAnomaly = true;
            anomalyTypes.push('VENDOR_ADDRESS_MISMATCH');
            log('Vendor address mismatch detected');
        }

        log('Generating final invoice verification summary');
        const summaryResult = await aiService.generateFinalVerificationSummary({
            proofType: 'invoice/receipt',
            outcome: hasAnomaly || forensicEditingDetected ? 'failed' : 'passed',
            anomalyTypes,
            verificationData: proofResult,
            fallbackSummary: aiResult.marathi_analysis
        });
        proofResult.final_verification_summary = summaryResult.summary;
        proofResult.final_verification_summary_word_count = summaryResult.word_count;
        proofResult.final_verification_summary_status = summaryResult.status;
        proofResult.verification_anomaly_types = anomalyTypes;
        const fullProofDetails = JSON.stringify(proofResult);

        for (const anomalyType of anomalyTypes) {
            if (anomalyType === 'FORGERY_DETECTED') continue;
            await asyncDb.query(
                `INSERT INTO anomaly_detections (
                    organization_id, project_id, expense_id, document_id, proof_type,
                    proof_url, anomaly_text, proof_details, verification_status, alert_message_status
                 )
                 VALUES (
                    ?, ?, ?, (SELECT document_id FROM expense_documents WHERE file_url = ? LIMIT 1),
                    'expense_document', ?, ?, ?, 'pending', 'pending'
                 )`,
                [organizationId, projectId, expenseId, primaryFile.location, primaryFile.location, anomalyType, fullProofDetails]
            );
            log('Anomaly saved with final summary', { anomalyType });
        }

        if (forensicEditingDetected) {
            log('Attaching OCR and Maps evidence to forgery anomaly');
            await asyncDb.query(
                `UPDATE anomaly_detections
                 SET proof_details = ?
                 WHERE organization_id = ? AND expense_id = ? AND proof_url = ? AND anomaly_text = 'FORGERY_DETECTED'`,
                [fullProofDetails, organizationId, expenseId, primaryFile.location]
            );
        }

        if (!hasAnomaly && !forensicEditingDetected) {
            log('All automated checks passed; approving expense');
            await asyncDb.query(
                `UPDATE expenses SET status = 'approved' WHERE expense_id = ?`,
                [expenseId]
            );
            await asyncDb.query(
                `INSERT INTO verified_proofs_data (organization_id, project_id, expense_id, document_id, information)
                 VALUES (?, ?, ?, (SELECT document_id FROM expense_documents WHERE file_url = ? LIMIT 1), ?)`,
                [organizationId, projectId, expenseId, primaryFile.location, fullProofDetails]
            );
            log('Expense approved and invoice OCR/Maps evidence saved');
            await queueVerificationNotification({
                organizationId, projectId, expenseId, guestToken,
                title: 'Verification Complete',
                body: 'The document or picture you uploaded passed verification.'
            });
            emitVerificationResult({
                io, organizationId, projectId, expenseId, guestToken,
                status: 'completed',
                proofType: 'document',
                message: 'The document or picture you uploaded passed verification.'
            });
        } else {
            log('Expense remains unapproved; review anomalies', {
                hasAnomaly,
                isForged: forensicEditingDetected
            });
            await asyncDb.query(
                `UPDATE expenses SET status = 'pending' WHERE expense_id = ?`,
                [expenseId]
            );
            await queueVerificationNotification({
                organizationId, projectId, expenseId, guestToken,
                title: 'Verification Failed',
                body: 'The document or picture you uploaded did not pass verification.'
            });
            emitVerificationResult({
                io, organizationId, projectId, expenseId, guestToken,
                status: 'failed',
                proofType: 'document',
                message: 'The document or picture you uploaded did not pass verification.'
            });
        }
    } catch (err) {
        console.error(`[Receipt Verification][expense ${expenseId}] Verification failed`, err);
        await queueVerificationNotification({
            organizationId, projectId, expenseId, guestToken,
            title: 'Verification Failed',
            body: 'The document or picture could not be verified.'
        }).catch(notificationError => {
            console.error(`[Receipt Verification][expense ${expenseId}] Failed to queue notification`, notificationError);
        });
        emitVerificationResult({
            io, organizationId, projectId, expenseId, guestToken,
            status: 'error',
            proofType: 'document',
            message: 'The document or picture could not be verified.'
        });
    } finally {
        if (asyncDb) asyncDb.release();
        log('Finished');
    }
};
