const cron = require('node-cron');
const db = require('../config/db');

const anomalyTranslations = {
    'PRICE_MISMATCH': "नोंदवलेली खर्चाची रक्कम आणि पावतीवरील एकूण रक्कम जुळत नाही.",
    'CONTEXT_MISMATCH': "पावतीवर खरेदी केलेल्या वस्तू आणि खर्चाचे दिलेले कारण एकमेकांशी विसंगत आहेत.",
    'FORGERY_DETECTED': "अपलोड केलेल्या पावतीमध्ये डिजिटल छेडछाड (Editing) झाल्याचा संशय आहे.",
    'CALCULATION_ERROR': "पावतीवरील एकूण रक्कम आणि त्यावरील वस्तूंच्या किमतीची बेरीज चुकीची आहे.",
    'CALCULATION_REVIEW_REQUIRED': "पावतीवरील गणित किंवा शब्दांतील रक्कम स्पष्टपणे तपासता आली नाही; कृपया तपासा.",
    'INVOICE_FORENSICS_REVIEW_REQUIRED': "पावतीच्या प्रतिमेची तांत्रिक तपासणी पूर्ण झाली नाही; कृपया दस्तऐवज स्वतः तपासा.",
    'DUPLICATE_RECEIPT': "ही पावती यापूर्वीच दुसऱ्या खर्चासाठी वापरण्यात आली आहे.",
    'MISSING_DELIVERY_PHOTO': "सामान मिळाल्याचा पुरावा जोडलेला नाही.",
    'DELIVERY_PHOTO_MISMATCH': "पावतीवर लिहिलेले सामान आणि डिलिव्हरी नंतर काढलेल्या फोटोमधील सामान वेगळे दिसत आहे.",
    'DELIVERY_LOCATION_MISSING': "डिलिव्हरी फोटोमध्ये GPS, पत्ता किंवा ठिकाणाची पडताळता येणारी माहिती उपलब्ध नाही.",
    'DELIVERY_LOCATION_ADDRESS_MISMATCH': "डिलिव्हरी फोटोवरील पत्ता आणि GPS/मॅप्सवरून मिळालेला पत्ता जुळत नाही.",
    'DELIVERY_EDITING_SOFTWARE': "फोटोच्या माहितीमध्ये फोटो-संपादन सॉफ्टवेअरचा उल्लेख आढळला आहे; कृपया तपासून पाहा.",
    'DELIVERY_BILL_UNAVAILABLE': "डिलिव्हरी फोटोची बिलाशी तुलना करता आली नाही, कारण या खर्चासाठी बिल उपलब्ध नाही.",
    'DELIVERY_AI_REVIEW_REQUIRED': "AI तपासणीत फोटो आणि बिलाबद्दल खात्रीशीर निष्कर्ष मिळाला नाही; कृपया स्वतः तपासा.",
    'DELIVERY_AI_EDITING_SUSPECTED': "फोटोमध्ये बदल केल्याची दृश्य चिन्हे AI तपासणीत दिसली; कृपया पुन्हा तपासा.",
    'FAKE_VENDOR_DETECTED': "पावतीवरील दुकान/संस्था गुगल मॅप्स (Google Maps) वर अस्तित्वात नसल्याचे निदर्शनास आले आहे.",
    'VENDOR_ADDRESS_MISMATCH': "पावतीवरील दुकानाचा पत्ता आणि गुगल मॅप्स (Google Maps) वरील अधिकृत पत्ता जुळत नाही."
};

let isProcessingAlerts = false;

cron.schedule('*/1 * * * * *', async () => {
    if (isProcessingAlerts) return;
    isProcessingAlerts = true;

    let connection;
    try {
        connection = await db.getConnection();
        const [groupedAnomalies] = await connection.query(`
            SELECT 
                ad.expense_id, ad.organization_id, ad.project_id, ad.proof_type,
                o.name AS organization_name, o.slug AS org_slug,
                COALESCE(op.name, 'General Account') AS project_name,
                e.title AS expense_title, e.amount AS expense_amount,
                GROUP_CONCAT(ad.anomaly_id) AS anomaly_ids,
                GROUP_CONCAT(ad.anomaly_text) AS anomaly_texts,
                MAX(ad.proof_details) AS proof_details_json
            FROM anomaly_detections ad
            JOIN organizations o ON ad.organization_id = o.organization_id
            LEFT JOIN organization_projects op ON ad.project_id = op.project_id
            JOIN expenses e ON ad.expense_id = e.expense_id
            WHERE ad.alert_message_status = 'pending'
            GROUP BY ad.expense_id, ad.organization_id, ad.project_id, ad.proof_type, o.name, o.slug, op.name, e.title, e.amount
            HAVING MAX(ad.created_at) <= NOW() - INTERVAL 2 SECOND
        `);

        for (const alertGroup of groupedAnomalies) {
            const anomalyTypes = [...new Set((alertGroup.anomaly_texts || '').split(',').filter(Boolean))];
            const anomalyIds = alertGroup.anomaly_ids.split(',');
            
            // Format the system-generated hardcoded reasons
            const marathiReasons = anomalyTypes
                .map((type, index) => `${index + 1}. ${anomalyTranslations[type] || "अज्ञात त्रुटी."}`)
                .join("\n");
                
            // Extract the AI's detailed Marathi analysis
          // Extract the AI's detailed Marathi analysis
            let aiDetailedFeedback = "";
            if (alertGroup.proof_details_json) {
                try {
                    // FIX: Check if it's already an object (auto-parsed by mysql2) or a string
                    const parsedDetails = typeof alertGroup.proof_details_json === 'string' 
                        ? JSON.parse(alertGroup.proof_details_json) 
                        : alertGroup.proof_details_json;      
                    const summary = parsedDetails
                        ? parsedDetails.final_verification_summary || parsedDetails.marathi_analysis
                        : '';
                    if (summary) {
                        aiDetailedFeedback = `${summary}\nतपासणीत दिसलेले मुद्दे:\n`;
                    }
                } catch (jsonErr) {
                    console.error("Failed to parse proof_details JSON for push notification:", jsonErr);
                }
            }
            
            const pushTitle = "⚠️ कृपया तपासा (Alert)";
            const proofLabel = alertGroup.proof_type === 'delivery_proof' ? 'डिलिव्हरी फोटो' : 'खर्चाच्या बिल/पावती';
            const pushBody = `${alertGroup.organization_name} — प्रकल्प: ${alertGroup.project_name}. खर्च: ${alertGroup.expense_title} (₹${alertGroup.expense_amount}). ${proofLabel} तपासणी:\n${aiDetailedFeedback}${marathiReasons}`;
            
            const pushUrl = alertGroup.project_id ? `/project?org=${alertGroup.org_slug}` : `/org?org=${alertGroup.org_slug}`;

            await connection.query(
                `INSERT INTO notification_queue (organization_id, guest_token, title, body, url, status, is_alarm)
                 VALUES (?, 'BROADCAST', ?, ?, ?, 'pending', 1)`,
                [alertGroup.organization_id, pushTitle, pushBody, pushUrl]
            );

            await connection.query(
                `UPDATE anomaly_detections SET alert_message_status = 'sent' WHERE anomaly_id IN (?)`, 
                [anomalyIds]
            );
        }
    } catch (error) {
        console.error("Alert Cron Job Error:", error);
    } finally {
        if (connection) connection.release();
        isProcessingAlerts = false;
    }

});