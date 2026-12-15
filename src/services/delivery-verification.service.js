const db = require('../config/db');
const documentProcessor = require('../utils/documentProcessor');
const aiService = require('./ai.service');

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
    description
}) => {
    let connection;
    try {
        const photoData = await documentProcessor.processDocument(primaryFile.key);
        const hasCoordinates =
            Number.isFinite(photoData.latitude) &&
            Number.isFinite(photoData.longitude) &&
            photoData.latitude >= -90 && photoData.latitude <= 90 &&
            photoData.longitude >= -180 && photoData.longitude <= 180;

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

        const [billRows] = await db.query(
            `SELECT d.file_url, d.file_type, v.information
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
        if (billRows.length > 0) {
            const bill = billRows[0];
            const billData = parseJson(bill.information);
            receiptLineItems = Array.isArray(billData.line_items) ? billData.line_items : [];
            receiptMimeType = bill.file_type || 'application/octet-stream';
            receiptBuffer = (await documentProcessor.processDocument(getS3Key(bill.file_url))).buffer;
        }

        const aiResult = await aiService.analyzeDeliveryPhoto({
            deliveryBuffer: photoData.buffer,
            deliveryMimeType: primaryFile.mimetype,
            receiptBuffer,
            receiptMimeType,
            receiptLineItems,
            expectedTitle: title,
            expectedDescription: description
        });

        const analysis = {
            ...aiResult,
            comparison_available: billRows.length > 0,
            invoice_line_items: receiptLineItems,
            delivery_metadata: {
                latitude: hasCoordinates ? photoData.latitude : null,
                longitude: hasCoordinates ? photoData.longitude : null,
                software: photoData.software,
                file_hash: photoData.fileHash
            }
        };
        const proofDetails = JSON.stringify(analysis);
        const anomalyTypes = [];

        if (!hasCoordinates) addReason(anomalyTypes, 'DELIVERY_LOCATION_MISSING');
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

        connection = await db.getConnection();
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
    } catch (error) {
        if (connection) await connection.rollback();
        console.error(`Delivery Verification Error (expense ${expenseId}, proof ${deliveryId}):`, error);
    } finally {
        if (connection) connection.release();
    }
};
