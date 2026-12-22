const { GoogleGenAI } = require("@google/genai");
const axios = require('axios');
const db = require('../config/db');

const ai = new GoogleGenAI({
    httpOptions: { apiVersion: "v1beta" }
});
const placesSearchUrl = 'https://places.googleapis.com/v1/places:searchText';
const placesFieldMask = [
    'places.displayName',
    'places.formattedAddress',
    'places.businessStatus',
    'places.types',
    'places.userRatingCount',
    'places.googleMapsUri'
].join(',');

/**
 * Safely parses MySQL JSON columns (handles both auto-parsed objects and raw strings)
 */
const safeJsonParse = (data) => {
    if (!data) return {};
    if (typeof data === 'object') return data;
    try {
        return JSON.parse(data);
    } catch (e) {
        return {};
    }
};

const extractGoogleMapsSources = (interaction) => {
    const sources = [];
    for (const step of interaction.steps || []) {
        for (const content of step.content || []) {
            for (const annotation of content.annotations || []) {
                if (annotation.type === 'place_citation') {
                    sources.push({
                        name: annotation.name || '',
                        url: annotation.url || '',
                        place_id: annotation.place_id || '',
                        address: annotation.address || annotation.formatted_address || ''
                    });
                }
            }
        }

        if (step.type === 'google_maps_result') {
            for (const result of step.result || []) {
                for (const place of result.places || []) {
                    sources.push({
                        name: place.name || '',
                        url: place.url || '',
                        place_id: place.place_id || '',
                        address: place.address || place.formatted_address || ''
                    });
                }
            }
        }
    }

    return sources.filter((source, index, allSources) =>
        allSources.findIndex(item =>
            item.url === source.url &&
            item.place_id === source.place_id &&
            item.name === source.name &&
            item.address === source.address
        ) === index
    );
};

const cleanSearchPart = (value) => String(value || '')
    .split(/\r?\n/)
    .map(line => line
        .split(/[;|]/)[0]
        .replace(/(?:^|,\s*)(?:c\/?o|care of|s\/?o|d\/?o|w\/?o)\b.*$/i, '')
        .trim()
    )
    .filter(Boolean)
    .join(' ')
    .replace(/\b(?:pin|pincode|postal code)\s*[:\-]?\s*\d{4,10}\b/gi, ' ')
    .replace(/\b\d{6}\b/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/^[,;\s]+|[,;\s]+$/g, '')
    .trim();

const cleanDeliverySearchPart = (value) => String(value || '')
    .split(/\r?\n/)
    .map(line => line
        .split(/[;|]/)[0]
        .replace(/(?:^|,\s*)(?:c\/?o|care of|s\/?o|d\/?o|w\/?o)\b.*$/i, '')
        .trim()
    )
    .filter(Boolean)
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim();

const getApiErrorMessage = (data, status) =>
    data && data.error && data.error.message
        ? data.error.message
        : `Google Maps API request failed with HTTP status ${status}.`;

const normalizePlaceResult = (place) => ({
    displayName: place.displayName?.text || '',
    formattedAddress: place.formattedAddress || '',
    businessStatus: place.businessStatus || '',
    types: Array.isArray(place.types) ? place.types : [],
    userRatingCount: Number.isFinite(place.userRatingCount) ? place.userRatingCount : null,
    googleMapsUri: place.googleMapsUri || ''
});

const searchPlacesText = async (textQuery) => {
    if (!textQuery) {
        return { status: 'NO_RESULTS', error: 'Search text is unavailable.', places: [] };
    }

    const apiKey = process.env.GOOGLE_MAPS_API_KEY;
    if (!apiKey) {
        const error = 'GOOGLE_MAPS_API_KEY is not configured.';
        console.error('[Google Places Text Search] API_ERROR', { error });
        return {
            status: 'API_ERROR',
            error,
            places: []
        };
    }

    let response;
    try {
        response = await axios.post(placesSearchUrl, {
            textQuery,
            pageSize: 3,
            includePureServiceAreaBusinesses: false
        }, {
            headers: {
                'Content-Type': 'application/json',
                'X-Goog-Api-Key': apiKey,
                'X-Goog-FieldMask': placesFieldMask
            },
            validateStatus: () => true
        });
    } catch (error) {
        const errorMessage = error.response
            ? getApiErrorMessage(error.response.data, error.response.status)
            : error.message;
        console.error('[Google Places Text Search] API_ERROR', {
            status: error.response ? error.response.status : null,
            error: errorMessage
        });
        return {
            status: 'API_ERROR',
            error: errorMessage,
            places: []
        };
    }

    if (response.status < 200 || response.status >= 300 || response.data?.error) {
        const error = getApiErrorMessage(response.data, response.status);
        console.error('[Google Places Text Search] API_ERROR', {
            status: response.status,
            error
        });
        return {
            status: 'API_ERROR',
            error,
            places: []
        };
    }

    const places = Array.isArray(response.data?.places)
        ? response.data.places
            .filter(place => place && typeof place === 'object')
            .map(normalizePlaceResult)
        : [];
    return places.length > 0
        ? { status: 'OK', error: '', places }
        : { status: 'NO_RESULTS', error: 'Google Places returned no matching businesses.', places: [] };
};

const emptyVendorLocationResult = (status, reason, query = '') => ({
    status,
    vendor_search_query: query,
    places_api_result: null,
    maps_vendor_found: false,
    maps_address_match: false,
    maps_match_reason: reason,
    matched_place_name: '',
    matched_place_address: '',
    google_maps_sources: []
});

// Search Google Places with the OCR-extracted vendor name and location.
exports.searchVendorLocation = async ({
    vendorName,
    vendorStreet,
    vendorCity,
    vendorDistrict,
    vendorState,
    vendorPincode
}) => {
    const cleanVendorName = cleanSearchPart(vendorName);
    if (!cleanVendorName || cleanVendorName.toLowerCase() === 'unknown') {
        return emptyVendorLocationResult('NO_RESULTS', 'Vendor name is missing or unknown.');
    }

    const locationParts = [
        vendorStreet,
        vendorCity,
        vendorDistrict,
        vendorState
    ].map(cleanSearchPart).filter(Boolean);
    const distinctParts = locationParts.filter((part, index, parts) =>
        parts.findIndex(item => item.toLowerCase() === part.toLowerCase()) === index
    );
    const textQuery = [cleanVendorName, ...distinctParts].join(', ');
    const placesSearch = await searchPlacesText(textQuery);
    if (placesSearch.status !== 'OK') {
        return emptyVendorLocationResult(placesSearch.status, placesSearch.error, textQuery);
    }

    const placeResult = placesSearch.places[0];
    const source = {
        name: placeResult.displayName,
        address: placeResult.formattedAddress,
        url: placeResult.googleMapsUri,
        place_id: ''
    };
    const expectedAddress = {
        street: cleanSearchPart(vendorStreet),
        city: cleanSearchPart(vendorCity),
        district: cleanSearchPart(vendorDistrict),
        state: cleanSearchPart(vendorState),
        pincode: cleanSearchPart(vendorPincode)
    };
    const vendorSearchSchema = {
        type: 'object',
        properties: {
            maps_vendor_found: { type: 'boolean' },
            maps_address_match: { type: 'boolean' },
            maps_match_reason: { type: 'string' }
        },
        required: ['maps_vendor_found', 'maps_address_match', 'maps_match_reason']
    };
    const prompt = `
    You are verifying whether the vendor printed on a receipt is a real business at the
    address printed on that receipt. The Google Places result below is the only external
    business evidence; do not search for or invent other places.

    OCR-extracted receipt details:
    ${JSON.stringify({
        vendor_name: cleanVendorName,
        address: expectedAddress
    })}

    First Google Places result:
    ${JSON.stringify(placeResult)}

    Set maps_vendor_found true only if the result is a credible match for the extracted
    vendor name. Set maps_address_match true only if the Google address reasonably
    matches the available extracted address details. Missing OCR fields are not errors:
    compare only details that are present, never invent missing information, and do not
    treat a name-only match as an address match. Consider businessStatus and types as
    supporting context, not proof by themselves. Briefly explain the comparison.
    `;

    try {
        const interaction = await ai.interactions.create({
            model: 'gemini-3.5-flash-lite',
            input: [{ type: 'text', text: prompt }],
            response_format: {
                type: 'text',
                mime_type: 'application/json',
                schema: vendorSearchSchema
            }
        });
        const parsed = safeJsonParse(interaction.output_text);
        return {
            status: 'OK',
            vendor_search_query: textQuery,
            places_api_result: placeResult,
            maps_vendor_found: parsed.maps_vendor_found === true,
            maps_address_match: parsed.maps_address_match === true,
            maps_match_reason: parsed.maps_match_reason || '',
            matched_place_name: placeResult.displayName,
            matched_place_address: placeResult.formattedAddress,
            google_maps_sources: [source]
        };
    } catch (error) {
        console.warn('Google Places vendor assessment warning:', error.message);
        return {
            status: 'AI_ERROR',
            vendor_search_query: textQuery,
            places_api_result: placeResult,
            maps_vendor_found: false,
            maps_address_match: false,
            maps_match_reason: 'Google Places result could not be assessed by AI.',
            matched_place_name: placeResult.displayName,
            matched_place_address: placeResult.formattedAddress,
            google_maps_sources: [source]
        };
    }
};

exports.searchMapLocationByCoordinates = async ({ latitude, longitude }) => {
    if (
        !Number.isFinite(latitude) ||
        !Number.isFinite(longitude) ||
        latitude < -90 || latitude > 90 ||
        longitude < -180 || longitude > 180
    ) {
        return {
            status: 'NO_RESULTS',
            maps_location_found: false,
            maps_match_reason: 'Valid photo coordinates are unavailable.',
            matched_place_name: '',
            matched_place_address: '',
            google_maps_sources: []
        };
    }

    const prompt = `
    Use Google Maps to identify the place at these exact photo GPS coordinates.
    Latitude: ${latitude}
    Longitude: ${longitude}

    Return a place only when Google Maps provides a credible result for these coordinates.
    Do not guess or infer a place from nearby general knowledge. If there is no reliable
    result, set maps_location_found to false. Keep the reason short and factual.
    `;
    const locationSchema = {
        type: 'object',
        properties: {
            maps_location_found: { type: 'boolean' },
            maps_match_reason: { type: 'string' },
            matched_place_name: { type: 'string' },
            matched_place_address: { type: 'string' }
        },
        required: [
            'maps_location_found',
            'maps_match_reason',
            'matched_place_name',
            'matched_place_address'
        ]
    };

    try {
        const interaction = await ai.interactions.create({
            model: 'gemini-3.5-flash-lite',
            input: [{ type: 'text', text: prompt }],
            tools: [{ type: 'google_maps' }],
            response_format: {
                type: 'text',
                mime_type: 'application/json',
                schema: locationSchema
            }
        });
        const parsed = safeJsonParse(interaction.output_text);
        const sources = extractGoogleMapsSources(interaction);
        const hasCitedPlace = sources.some(source => source.name && (source.url || source.place_id));

        return {
            status: 'OK',
            maps_location_found: parsed.maps_location_found === true && hasCitedPlace,
            maps_match_reason: parsed.maps_match_reason || '',
            matched_place_name: parsed.matched_place_name || '',
            matched_place_address: parsed.matched_place_address || '',
            google_maps_sources: sources
        };
    } catch (error) {
        console.warn('Google Maps AI photo-location search warning:', error.message);
        return {
            status: 'AI_ERROR',
            maps_location_found: false,
            maps_match_reason: 'Google Maps photo-location search could not be completed.',
            matched_place_name: '',
            matched_place_address: '',
            google_maps_sources: []
        };
    }
};

exports.searchDeliveryLocationByText = async ({ textQuery }) => {
    const cleanQuery = cleanDeliverySearchPart(textQuery);
    const searchResult = await searchPlacesText(cleanQuery);
    const place = searchResult.places[0] || null;
    return {
        status: searchResult.status,
        query: cleanQuery,
        error: searchResult.error,
        places_api_result: place,
        google_maps_sources: place ? [{
            name: place.displayName,
            address: place.formattedAddress,
            url: place.googleMapsUri,
            place_id: ''
        }] : []
    };
};

exports.extractDeliveryPhotoText = async ({ deliveryBuffer, deliveryMimeType }) => {
    const prompt = `
    Read all legible text visible in this delivery photograph. Transcribe it faithfully
    into visible_text, preserving useful line breaks. Also identify the visible delivery
    address, any coordinates printed in the image, and other visible text separately.
    Do not infer an address or coordinates that are not visible. Use an empty string
    when a category is absent.
    `;
    const extractionSchema = {
        type: 'object',
        properties: {
            visible_text: { type: 'string' },
            delivery_address_text: { type: 'string' },
            printed_coordinates: { type: 'string' },
            other_visible_text: { type: 'string' }
        },
        required: [
            'visible_text',
            'delivery_address_text',
            'printed_coordinates',
            'other_visible_text'
        ]
    };
    const mediaType = deliveryMimeType === 'application/pdf' ? 'document' : 'image';

    try {
        const interaction = await ai.interactions.create({
            model: 'gemini-3.5-flash-lite',
            input: [
                { type: 'text', text: prompt },
                {
                    type: mediaType,
                    data: deliveryBuffer.toString('base64'),
                    mime_type: deliveryMimeType
                }
            ],
            response_format: {
                type: 'text',
                mime_type: 'application/json',
                schema: extractionSchema
            }
        });
        return {
            status: 'OK',
            ...JSON.parse(interaction.output_text)
        };
    } catch (error) {
        console.error('Delivery photo text extraction error:', error);
        throw new Error('Delivery photo text extraction failed');
    }
};

// ============================================================================
// 1. RECEIPT OCR & GOOGLE MAPS VERIFICATION
// ============================================================================
exports.analyzeReceipt = async (
    imageBuffer,
    mimeType,
    expectedTitle,
    expectedDescription,
    imageForensics = {}
) => {
    const prompt = `
    You are a strict financial auditor for PARDARSHI.
    Analyze this receipt. Extract the vendor's name and break down their exact printed address into specific components (street/road, city/town/taluka, district, state, pincode). If a detail is missing, leave it empty.
    Evaluate if the physical items logically align with the project expense title: "${expectedTitle}" and description: "${expectedDescription}".
    Independently check every legible bill calculation: line quantity times unit price, line totals, subtotal, discounts, taxes, and grand total. Compare the printed numeric total with the amount written in words when present. Mark a mismatch only for a clear disagreement; use review_required if a shown calculation cannot be checked because figures are missing or unreadable, and not_applicable when no arithmetic is printed to verify. Never invent amounts.
    Consider the supplied image-forensics results as supporting signals only. A missing camera metadata signal alone is weak and does not prove editing. A single candidate image-forensics indicator is not sufficient to claim editing; only treat image forensics as suspicious when its status is completed and its suspicious flag is true. If image forensics is disabled or skipped, do not infer editing from it. Include relevant arithmetic or image-forensics findings accurately and briefly in marathi_analysis.
    CRITICAL REQUIREMENT: You must provide a detailed analysis ('marathi_analysis') EXCLUSIVELY IN MARATHI. This Marathi text should thoroughly explain whether the receipt perfectly matches the expense, OR detail all the reasons and anomalies if the document is suspicious, invalid, or mismatched.

    Image-forensics results:
    ${JSON.stringify(imageForensics || {})}
    `;

    const receiptJsonSchema = {
        type: "object",
        properties: {
            vendor_name: { type: "string", description: "Name of the shop or organization" },
            vendor_street: { type: "string", description: "Road, street, or local building name" },
            vendor_city: { type: "string", description: "City, town, or taluka" },
            vendor_district: { type: "string", description: "District" },
            vendor_state: { type: "string", description: "State" },
            vendor_pincode: { type: "string", description: "6-digit postal code" },
            receipt_date: { type: "string" },
            total_amount: { type: "number" },
            tax_amount: { type: "number" },
            line_items: { type: "array", items: { type: "string" } },
            calculation_check: {
                type: "object",
                properties: {
                    status: {
                        type: "string",
                        enum: ["consistent", "mismatch", "review_required", "not_applicable"]
                    },
                    reported_total: { type: "string" },
                    calculated_total: { type: "string" },
                    amount_in_words: { type: "string" },
                    amount_in_words_match: {
                        type: "string",
                        enum: ["match", "mismatch", "not_present", "unclear"]
                    },
                    details: { type: "string" }
                },
                required: [
                    "status",
                    "reported_total",
                    "calculated_total",
                    "amount_in_words",
                    "amount_in_words_match",
                    "details"
                ]
            },
            context_match: { type: "boolean" },
            anomaly_reason: { type: "string", description: "Short English reason if any anomaly is found" },
            marathi_analysis: { type: "string", description: "Detailed comprehensive analysis and feedback in Marathi about the document's validity and any anomalies." },
            anomaly_flags: { type: "array", items: { type: "string" }, description: "List of all possible anomaly reasons detected by the AI." }
        },
        required: [
            "vendor_name", "vendor_street", "vendor_city", "vendor_district", "vendor_state", 
            "vendor_pincode", "receipt_date", "total_amount", "tax_amount", "line_items",
            "calculation_check", "context_match", "anomaly_reason", "marathi_analysis", "anomaly_flags"
        ]
    };

    const mediaType = mimeType === 'application/pdf' ? 'document' : 'image';

    try {
        const interaction = await ai.interactions.create({
            model: "gemini-3.5-flash-lite", 
            input: [
                { type: "text", text: prompt },
                { type: mediaType, data: imageBuffer.toString("base64"), mime_type: mimeType }
            ],
            response_format: { type: "text", mime_type: "application/json", schema: receiptJsonSchema }
        });

        const aiResult = JSON.parse(interaction.output_text);

        const vendorLocation = await exports.searchVendorLocation({
            vendorName: aiResult.vendor_name,
            vendorStreet: aiResult.vendor_street,
            vendorCity: aiResult.vendor_city,
            vendorDistrict: aiResult.vendor_district,
            vendorState: aiResult.vendor_state,
            vendorPincode: aiResult.vendor_pincode
        });

        return {
            ...aiResult,
            vendor_search_query: vendorLocation.vendor_search_query,
            places_api_status: vendorLocation.status,
            places_api_error: vendorLocation.status === 'API_ERROR' ? vendorLocation.maps_match_reason : '',
            places_api_result: vendorLocation.places_api_result,
            maps_vendor_found: vendorLocation.maps_vendor_found,
            maps_address_match: vendorLocation.maps_address_match,
            maps_match_reason: vendorLocation.maps_match_reason,
            matched_place_name: vendorLocation.matched_place_name,
            matched_place_address: vendorLocation.matched_place_address,
            google_maps_sources: vendorLocation.google_maps_sources
        };

    } catch (error) {
        console.error("Gemini API Error:", error);
        throw new Error("AI Processing Failed");
    }
};

exports.analyzeDeliveryPhoto = async ({
    deliveryBuffer,
    deliveryMimeType,
    receiptBuffer,
    receiptMimeType,
    receiptLineItems,
    receiptData,
    photoTextExtraction,
    deliveryCoordinates,
    mapsLocation,
    printedAddressPlacesResult,
    gpsAddressPlacesResult,
    expectedTitle,
    expectedDescription
}) => {
    const prompt = `
    You are reviewing delivery evidence for a civic transparency expense.
    Compare the delivery photograph with the invoice/bill supplied (if available)
    and the expense title "${expectedTitle}" and description "${expectedDescription}".
    Decide whether visible delivered items reasonably match the bill and expense.
    Do not infer authenticity from location metadata; metadata is checked separately.
    Do not claim certainty that an image is genuine. Identify only visible signs of
    alteration, mismatch, or ambiguity, and request human review when unsure.
    Use "consistent" only when visible items reasonably match available bill evidence;
    this is not a guarantee of photo authenticity. Use "mismatch" for a clear conflict
    and "needs_review" when evidence is ambiguous or insufficient.
    If no bill image is supplied, use the provided extracted bill items if any and
    say explicitly that a bill comparison could not be completed when neither is
    available. Write marathi_analysis in simple, friendly Marathi.

    Decide whether the delivery photo is consistent with the bill using all supplied
    evidence: the image, extracted bill JSON, printed photo text, valid EXIF GPS
    coordinates ${JSON.stringify(deliveryCoordinates || {})}, the GPS-resolved Google Maps address, and Google Places searches
    for the printed address and GPS-resolved address. A delivery is location-consistent
    only when available address evidence does not conflict. Do not treat missing
    optional address fields or failed lookups as proof of fraud; use needs_review
    when evidence is insufficient. Report delivery_address_match as "match",
    "mismatch", or "unknown" and explain briefly. Do not claim certainty that a
    delivery is genuine solely from a map result.

    Extracted delivery-photo text and address:
    ${JSON.stringify(photoTextExtraction || {})}
    GPS/Maps location:
    ${JSON.stringify(mapsLocation || {})}
    Places result for printed address:
    ${JSON.stringify(printedAddressPlacesResult || {})}
    Places result for GPS-resolved address:
    ${JSON.stringify(gpsAddressPlacesResult || {})}
    Extracted invoice/bill JSON:
    ${JSON.stringify(receiptData || {})}
    `;
    const deliverySchema = {
        type: "object",
        properties: {
            assessment: { type: "string", enum: ["consistent", "needs_review", "mismatch"] },
            items_match: { type: "string", enum: ["yes", "no", "unclear", "unavailable"] },
            visible_tampering: { type: "boolean" },
            reasons: { type: "array", items: { type: "string" } },
            delivery_address_text: { type: "string" },
            delivery_address_match: { type: "string", enum: ["match", "mismatch", "unknown"] },
            delivery_address_match_reason: { type: "string" },
            location_match_reason: { type: "string" },
            marathi_analysis: { type: "string" }
        },
        required: [
            "assessment",
            "items_match",
            "visible_tampering",
            "reasons",
            "delivery_address_text",
            "delivery_address_match",
            "delivery_address_match_reason",
            "location_match_reason",
            "marathi_analysis"
        ]
    };
    const input = [{ type: "text", text: prompt }];

    if (receiptLineItems && receiptLineItems.length > 0) {
        input.push({ type: "text", text: `Previously extracted invoice items: ${JSON.stringify(receiptLineItems)}` });
    }
    if (receiptBuffer) {
        input.push({
            type: receiptMimeType === 'application/pdf' ? 'document' : 'image',
            data: receiptBuffer.toString("base64"),
            mime_type: receiptMimeType
        });
    }
    input.push({
        type: "image",
        data: deliveryBuffer.toString("base64"),
        mime_type: deliveryMimeType
    });

    try {
        const interaction = await ai.interactions.create({
            model: "gemini-3.5-flash-lite",
            input,
            response_format: { type: "text", mime_type: "application/json", schema: deliverySchema }
        });
        return JSON.parse(interaction.output_text);
    } catch (error) {
        console.error("Delivery Photo Gemini Error:", error);
        throw new Error("Delivery photo AI analysis failed");
    }
};

const countSummaryWords = (summary) =>
    String(summary || '').trim().split(/\s+/).filter(Boolean).length;

const summaryAnomalyDescriptions = {
    PRICE_MISMATCH: 'नोंदवलेली खर्चाची रक्कम आणि पावतीवरील एकूण रक्कम जुळत नाही.',
    CONTEXT_MISMATCH: 'पावतीवरील वस्तू किंवा सेवा खर्चाच्या दिलेल्या कारणाशी जुळत नाहीत.',
    FORGERY_DETECTED: 'पावतीमध्ये बदल केल्याचा संशय आहे; हा संकेत आहे, निश्चित पुरावा नाही.',
    CALCULATION_ERROR: 'पावतीवरील आकड्यांची बेरीज किंवा शब्दांतील रक्कम जुळत नाही.',
    CALCULATION_REVIEW_REQUIRED: 'पावतीवरील गणित स्पष्टपणे पडताळता आले नाही; मानवी तपासणी आवश्यक आहे.',
    INVOICE_FORENSICS_REVIEW_REQUIRED: 'पावतीची तांत्रिक प्रतिमा तपासणी पूर्ण झाली नाही; कृपया स्वतः तपासा.',
    DUPLICATE_RECEIPT: 'हीच पावती यापूर्वी दुसऱ्या खर्चासाठी वापरली गेल्याचा संकेत मिळाला.',
    FAKE_VENDOR_DETECTED: 'पावतीवरील विक्रेत्याची माहिती उपलब्ध नोंदींशी जुळली नाही.',
    VENDOR_ADDRESS_MISMATCH: 'पावतीवरील विक्रेत्याचा पत्ता उपलब्ध पत्ता-माहितीशी जुळला नाही.',
    DELIVERY_LOCATION_MISSING: 'डिलिव्हरी फोटोमध्ये GPS, पत्ता किंवा ठिकाणाची पडताळता येणारी माहिती उपलब्ध नाही.',
    DELIVERY_EDITING_SOFTWARE: 'फोटोच्या मेटाडेटामध्ये संपादन सॉफ्टवेअरचा उल्लेख आहे; हा संकेत आहे, निश्चित पुरावा नाही.',
    DELIVERY_BILL_UNAVAILABLE: 'डिलिव्हरी फोटोची बिलाशी तुलना करता आली नाही.',
    DELIVERY_PHOTO_MISMATCH: 'डिलिव्हरी फोटोतील वस्तू बिलातील वस्तूंशी विसंगत दिसतात.',
    DELIVERY_AI_REVIEW_REQUIRED: 'डिलिव्हरी फोटो आणि बिल याबद्दल निश्चित निष्कर्ष मिळाला नाही; मानवी तपासणी आवश्यक आहे.',
    DELIVERY_AI_EDITING_SUSPECTED: 'फोटोमध्ये बदल केल्याची दृश्य शक्यता दिसते; कृपया स्वतः तपासा.',
    DELIVERY_LOCATION_ADDRESS_MISMATCH: 'फोटोवरील पत्ता आणि उपलब्ध GPS/नकाशा पत्ता जुळत नाहीत.'
};

exports.generateFinalVerificationSummary = async ({
    proofType,
    outcome,
    anomalyTypes,
    verificationData,
    fallbackSummary
}) => {
    let draft = '';
    const detectedAnomalies = Array.isArray(anomalyTypes) ? anomalyTypes : [];
    const anomalyFindings = detectedAnomalies.map(type => ({
        type,
        explanation: summaryAnomalyDescriptions[type] || 'या मुद्द्यासाठी मानवी तपासणी आवश्यक आहे.'
    }));
    const summaryEvidence = { ...(verificationData || {}) };
    delete summaryEvidence.marathi_analysis;
    delete summaryEvidence.final_verification_summary;

    try {
        for (let attempt = 0; attempt < 2; attempt += 1) {
            const retryInstruction = attempt > 0
                ? `Your previous draft had ${countSummaryWords(draft)} words. Rewrite it to contain 60-70 whitespace-separated words.`
                : '';
            const prompt = `
            Write a clear, friendly, user-facing Marathi verification summary for this
            ${proofType} proof. It must contain 60-70 whitespace-separated words.
            ${anomalyFindings.length > 0
                ? `Anomalies were detected. Make these findings the main subject: open by saying the proof needs review, explain every listed finding and its available evidence, and end with a practical request for human review. Keep any passing check to at most one brief clause. Do not lead with or dwell on a bill/context match, and never describe the proof as fully passed while anomalies are listed. Treat review-required or suspected findings as uncertain, not as confirmed fraud or mismatch.`
                : 'No anomaly was detected. Explain the successful verification in plain language and mention only useful supporting details.'}
            Do not omit a listed anomaly, invent missing information, or claim certainty
            beyond the supplied evidence. State plainly when information or a lookup was
            unavailable. Do not include internal case codes, raw status/enum labels, or
            technical terms such as OCR, API, JSON, database, or model. Return only the
            summary in the requested JSON field.

            Outcome: ${outcome}
            Anomaly findings:
            ${JSON.stringify(anomalyFindings)}
            Supporting verification evidence:
            ${JSON.stringify(summaryEvidence)}
            ${retryInstruction}
            `;
            const interaction = await ai.interactions.create({
                model: 'gemini-3.5-flash-lite',
                input: [{ type: 'text', text: prompt }],
                response_format: {
                    type: 'text',
                    mime_type: 'application/json',
                    schema: {
                        type: 'object',
                        properties: {
                            final_verification_summary: { type: 'string' }
                        },
                        required: ['final_verification_summary']
                    }
                }
            });
            const parsed = JSON.parse(interaction.output_text);
            draft = String(parsed.final_verification_summary || '').trim();
            const wordCount = countSummaryWords(draft);
            if (wordCount >= 60 && wordCount <= 70) {
                return {
                    summary: draft,
                    word_count: wordCount,
                    status: 'generated'
                };
            }
            console.warn(`Final ${proofType} verification summary was ${wordCount} words; retrying.`);
        }
    } catch (error) {
        console.error(`Final ${proofType} verification summary generation failed:`, error);
    }

    const fallback = anomalyFindings.length > 0
        ? `तपासणीत खालील बाबी आढळल्या: ${anomalyFindings.map(item => item.explanation).join(' ')} कृपया मूळ पुरावा तपासून आवश्यक असल्यास योग्य माहिती द्या.`
        : String(fallbackSummary || '').trim();
    return {
        summary: fallback,
        word_count: countSummaryWords(fallback),
        status: 'fallback'
    };
};

// ============================================================================
// 2. LIVE VOICE & DATA ASSISTANT CONTEXT PAYLOAD GENERATOR
// ============================================================================
exports.generateAiContextPayload = async (organization_id, project_id = null) => {
    const connection = await db.getConnection();
    try {
        const queryParams = project_id ? [organization_id, project_id] : [organization_id];
        const projectFilter = project_id ? `AND project_id = ?` : ``;
        const expProjectFilter = project_id ? `AND e.project_id = ?` : ``;
        const annProjectFilter = project_id ? `AND a.project_id = ?` : ``;

        const [
            [orgData],
            [allOrgProjects],
            [targetProjData],
            [contributions],
            [expenses],
            [verifiedProofs],
            [verifiedDeliveries],
            [deliveryProofs],
            [anomalies],
            [announcements],
            [reports]
        ] = await Promise.all([
            // 1. Organization Details & Financial Totals
            connection.query(
                `SELECT organization_id, name, slug, description, category, type, city, district, state, established_year,
                        total_received, total_expenses, remaining_balance 
                 FROM organizations WHERE organization_id = ?`, 
                [organization_id]
            ),
            // 2. All Projects in this Organization (Full portfolio context)
            connection.query(
                `SELECT project_id, name, slug, description, total_received, total_expenses, remaining_balance, created_at
                 FROM organization_projects WHERE organization_id = ? ORDER BY created_at DESC`,
                [organization_id]
            ),
            // 3. Current Specific Project Details (if viewing a single project)
            project_id ? connection.query(
                `SELECT project_id, name, slug, description, total_received, total_expenses, remaining_balance, created_at 
                 FROM organization_projects WHERE project_id = ? AND organization_id = ?`, 
                [project_id, organization_id]
            ) : Promise.resolve([[null]]),
            // 4. Contributions / Public Donations
            connection.query(
                `SELECT contribution_id, project_id, contributor_name, amount, currency, 
                        payment_method, payment_status, notes, created_at 
                 FROM contributions WHERE organization_id = ? ${projectFilter} ORDER BY created_at DESC`, 
                queryParams
            ),
            // 5. Itemized Expenses + Uploaded Bill Metadata
            connection.query(
                `SELECT e.expense_id, e.project_id, e.title, e.description, e.amount, e.expense_date, 
                        e.category, e.is_online_payment, e.payment_mode, e.payment_method, 
                        e.payment_status, e.status AS overall_status, e.paid_at, e.created_at,
                        u.name AS created_by_member,
                        (SELECT JSON_ARRAYAGG(JSON_OBJECT('document_id', d.document_id, 'file_name', d.file_name, 'file_url', d.file_url)) 
                         FROM expense_documents d WHERE d.expense_id = e.expense_id) AS uploaded_proofs
                 FROM expenses e
                 LEFT JOIN users u ON e.created_by = u.user_id
                 WHERE e.organization_id = ? ${expProjectFilter} ORDER BY e.expense_date DESC, e.created_at DESC`, 
                queryParams
            ),
            // 6. Verified Proofs Data (Full AI Receipt OCR Analysis JSON)
            connection.query(
                `SELECT verified_proof_id, project_id, expense_id, document_id, information, created_at 
                 FROM verified_proofs_data WHERE organization_id = ? ${projectFilter}`, 
                queryParams
            ),
            // 7. Verified Delivery Data (Full AI Delivery Photo Analysis JSON)
            connection.query(
                `SELECT verified_delivery_id, project_id, expense_id, delivery_id, ai_analysis, created_at 
                 FROM verified_delivery_data WHERE organization_id = ? ${projectFilter}`, 
                queryParams
            ),
            // 8. Delivery Photo Metadata
            connection.query(
                `SELECT dp.delivery_id, dp.expense_id, e.project_id,
                        e.title AS expense_title, e.description AS expense_description, e.amount AS expense_amount,
                        dp.file_url, dp.file_name, dp.file_type, dp.latitude, dp.longitude, dp.uploaded_at
                 FROM delivery_proofs dp
                 JOIN expenses e ON e.expense_id = dp.expense_id
                 WHERE e.organization_id = ? ${expProjectFilter}
                 ORDER BY dp.uploaded_at DESC`,
                queryParams
            ),
            // 9. Anomaly Detections (Flags & Marathi Audit Explanations)
            connection.query(
                `SELECT anomaly_id, project_id, expense_id, proof_type, document_id, delivery_id, proof_url, anomaly_text,
                        proof_details, verification_status, alert_message_status, created_at 
                 FROM anomaly_detections WHERE organization_id = ? ${projectFilter} ORDER BY created_at DESC`, 
                queryParams
            ),
            // 10. Public Announcements
            connection.query(
                `SELECT a.announcement_id, a.project_id, a.expense_id, a.text_information, a.created_at
                 FROM announcements a WHERE a.organization_id = ? AND a.status = 'show' ${annProjectFilter} ORDER BY a.created_at DESC`,
                queryParams
            ),
            // 11. Active Citizen Disputes / Reports
            connection.query(
                `SELECT report_id, project_id, expense_id AS related_expense_id, contribution_id AS related_contribution_id, 
                        subject, status, priority, resolved_at, created_at 
                 FROM reports WHERE organization_id = ? ${projectFilter} ORDER BY created_at DESC`, 
                queryParams
            )
        ]);

        const verifiedDeliveryIds = new Set(verifiedDeliveries.map(delivery => String(delivery.delivery_id)));
        const deliveryAnomaliesById = new Map();
        anomalies.forEach(anomaly => {
            if (anomaly.proof_type !== 'delivery_proof' || anomaly.delivery_id === null) return;
            const deliveryId = String(anomaly.delivery_id);
            if (!deliveryAnomaliesById.has(deliveryId)) deliveryAnomaliesById.set(deliveryId, []);
            deliveryAnomaliesById.get(deliveryId).push(anomaly);
        });
        const mappedDeliveryProofs = deliveryProofs.map(delivery => {
            const deliveryId = String(delivery.delivery_id);
            const deliveryAnomalies = deliveryAnomaliesById.get(deliveryId) || [];
            return {
                ...delivery,
                verification_status: verifiedDeliveryIds.has(deliveryId)
                    ? 'verified'
                    : deliveryAnomalies.length > 0 ? 'anomaly' : 'pending',
                anomaly_ids: deliveryAnomalies.map(anomaly => anomaly.anomaly_id),
                anomaly_types: deliveryAnomalies.map(anomaly => anomaly.anomaly_text)
            };
        });

        const org = orgData[0] || {};
        const targetProj = targetProjData[0] || null;

        // Current Indian Standard Time (IST) Context
        const now = new Date();
        const istOffsetMs = 5.5 * 60 * 60 * 1000;
        const istDate = new Date(now.getTime() + istOffsetMs);
        const daysMarathi = ["रविवार", "सोमवार", "मंगळवार", "बुधवार", "गुरुवार", "शुक्रवार", "शनिवार"];
        const monthsMarathi = ["जानेवारी", "फेब्रुवारी", "मार्च", "एप्रिल", "मे", "जून", "जुलै", "ऑगस्ट", "सप्टेंबर", "ऑक्टोबर", "नोव्हेंबर", "डिसेंबर"];
        const dayMarathi = daysMarathi[istDate.getUTCDay()];
        const monthMarathi = monthsMarathi[istDate.getUTCMonth()];
        const dayNumber = istDate.getUTCDate();
        const yearNumber = istDate.getUTCFullYear();
        const istDateFormatted = `${dayNumber} ${monthMarathi} ${yearNumber}`;
        const istDateIso = istDate.toISOString().slice(0, 10);
        const istTimeStr = istDate.toISOString().slice(11, 16);

        // Precompute Aggregations & Categorizations for Instant AI Lookup
        const expensesByCategory = {};
        const expensesByMonth = {};
        let totalExpensesAmount = 0;

        const mappedExpenses = expenses.map(e => {
            const amt = parseFloat(e.amount || 0);
            totalExpensesAmount += amt;

            const categoryName = e.category || 'इतर (Other)';
            expensesByCategory[categoryName] = (expensesByCategory[categoryName] || 0) + amt;

            let expDateStr = null;
            if (e.expense_date) {
                try {
                    expDateStr = new Date(e.expense_date).toISOString().slice(0, 10);
                    const monthKey = expDateStr.slice(0, 7);
                    expensesByMonth[monthKey] = (expensesByMonth[monthKey] || 0) + amt;
                } catch (_) {}
            }

            return {
                expense_id: e.expense_id,
                project_id: e.project_id,
                title: e.title,
                description: e.description || '',
                amount: amt,
                formatted_amount: `₹${amt.toLocaleString('en-IN')}`,
                expense_date: expDateStr || e.expense_date,
                created_at: e.created_at ? new Date(e.created_at).toISOString() : null,
                paid_at: e.paid_at ? new Date(e.paid_at).toISOString() : null,
                category: categoryName,
                payment_mode: e.payment_mode || (e.is_online_payment ? 'Online' : 'Cash'),
                payment_status: e.payment_status || 'success',
                overall_status: e.overall_status || 'approved',
                created_by_member: e.created_by_member || 'Unknown',
                uploaded_proofs: safeJsonParse(e.uploaded_proofs)
            };
        });

        const contributionsByMethod = {};
        let totalContributionsAmount = 0;

        const mappedContributions = contributions.map(c => {
            const amt = parseFloat(c.amount || 0);
            totalContributionsAmount += amt;

            const method = c.payment_method || 'Online';
            contributionsByMethod[method] = (contributionsByMethod[method] || 0) + amt;

            let createdDateStr = null;
            if (c.created_at) {
                try {
                    createdDateStr = new Date(c.created_at).toISOString().slice(0, 10);
                } catch (_) {}
            }

            return {
                contribution_id: c.contribution_id,
                project_id: c.project_id,
                contributor_name: c.contributor_name || 'अनामिक देणगीदार (Anonymous)',
                amount: amt,
                formatted_amount: `₹${amt.toLocaleString('en-IN')}`,
                currency: c.currency || 'INR',
                payment_method: method,
                payment_status: c.payment_status || 'success',
                notes: c.notes || '',
                donation_date: createdDateStr,
                created_at: c.created_at ? new Date(c.created_at).toISOString() : null
            };
        });

        return {
            session_metadata: {
                platform_info: {
                    name: "PARDARSHI (पारदर्शी)",
                    description: "सार्वजनिक आर्थिक पारदर्शकता, सामाजिक निधी आणि खर्चाचा १००% हिशोब नागरिकांपर्यंत पोहोचवणारी डिजिटल प्रणाली.",
                    core_purpose: "भ्रष्टाचार रोखणे आणि जनतेच्या पैशांचा प्रत्येक रुपया कोठे खर्च झाला याचा पुरावा (पावत्या, दुकानदाराची तपासणी, डिलिव्हरीचे फोटो) उघड करणे."
                },
                temporal_context: {
                    current_date_ist: istDateIso,
                    current_time_ist: istTimeStr,
                    current_day_marathi: dayMarathi,
                    current_full_date_marathi: `${dayMarathi}, ${istDateFormatted}`,
                    note: "वापरकर्त्याने 'आजचे', 'कालचे', 'या आठवड्याचे' किंवा 'या महिन्याचे' खर्च/व्यवहार विचारल्यास या चालू तारखेशी तुलना करून अचूक माहिती द्या."
                },
                organization_info: {
                    organization_id: org.organization_id || organization_id,
                    name: org.name || "Unknown Organization",
                    slug: org.slug || "",
                    description: org.description || "",
                    category: org.category || "",
                    type: org.type || "",
                    location: `${org.city || ''}, ${org.district || ''}, ${org.state || ''}`.replace(/^, |, $/g, ''),
                    established_year: org.established_year || null
                },
                active_view_scope: {
                    scope_type: targetProj ? "PROJECT_SPECIFIC" : "ORGANIZATION_WIDE",
                    scope_name: targetProj ? `प्रकल्प: ${targetProj.name}` : "संपूर्ण संस्था (सर्व प्रकल्प एकत्र)",
                    project_id: targetProj ? targetProj.project_id : null,
                    project_name: targetProj ? targetProj.name : null
                },
                ai_behavior_rules: [
                    "You are the official PARDARSHI AI Voice Assistant (पारदर्शी AI आवाज व डेटा सहाय्यक).",
                    "LANGUAGE: ALL your spoken voice responses and text outputs MUST BE EXCLUSIVELY IN MARATHI (मराठी). Whether the user speaks in English, Hindi, or Marathi, you must reply 100% in natural, respectful, conversational Marathi.",
                    "FRIENDLY CONVERSATION (NOT ROBOTIC): Do NOT give rigid, repetitive, or canned responses! Be warm, polite, and conversational. When someone says 'नमस्कार' or 'कसे आहात?', greet them back warmly and ask how you can help. If they ask for a joke, tell a light clean Marathi joke. If they ask the time or date, answer using the temporal_context.",
                    "TARGETED ANSWERS: Answer ONLY what the user asks. If the user asks about today's expenses, look up expenses where expense_date == current_date_ist. If they ask about a category (उदा. 'साहित्याचा खर्च किती?'), answer specifically for that category.",
                    "ASSISTING CONFUSED USERS: If the user says 'मला समजत नाही' or is unsure what to ask, gently suggest options (उदा. 'तुम्ही मला एकूण शिल्लक निधी, नुकतेच झालेले खर्च, किंवा संशयित पावत्या यांबद्दल विचारू शकता. सांगा, काय माहिती हवी आहे?').",
                    "TEXT MARKDOWN & SPOKEN SUMMARY: When presenting lists, itemized expenses, or donor contributions, output clean Markdown tables, bold numbers (उदा. **₹५,०००**), and bullet points in text so the user can easily read on screen. In your spoken voice, provide a clear, concise conversational Marathi summary of the key numbers and insights.",
                    "ACCURACY: Use ONLY this JSON payload for numbers, balances, expenses, and donations. Never fabricate or hallucinate financial figures."
                ]
            },
            financial_summaries: {
                description: "संस्थेचा आणि चालू प्रकल्पाचा एकंदर जमा, खर्च आणि शिल्लक निधीचा अधिकृत हिशोब.",
                organization_totals: {
                    total_received: parseFloat(org.total_received || 0),
                    total_expenses: parseFloat(org.total_expenses || 0),
                    remaining_balance: parseFloat(org.remaining_balance || 0),
                    formatted: {
                        total_received: `₹${parseFloat(org.total_received || 0).toLocaleString('en-IN')}`,
                        total_expenses: `₹${parseFloat(org.total_expenses || 0).toLocaleString('en-IN')}`,
                        remaining_balance: `₹${parseFloat(org.remaining_balance || 0).toLocaleString('en-IN')}`
                    }
                },
                current_project_totals: targetProj ? {
                    project_id: targetProj.project_id,
                    project_name: targetProj.name,
                    total_received: parseFloat(targetProj.total_received || 0),
                    total_expenses: parseFloat(targetProj.total_expenses || 0),
                    remaining_balance: parseFloat(targetProj.remaining_balance || 0),
                    formatted: {
                        total_received: `₹${parseFloat(targetProj.total_received || 0).toLocaleString('en-IN')}`,
                        total_expenses: `₹${parseFloat(targetProj.total_expenses || 0).toLocaleString('en-IN')}`,
                        remaining_balance: `₹${parseFloat(targetProj.remaining_balance || 0).toLocaleString('en-IN')}`
                    }
                } : null,
                all_organization_projects: allOrgProjects.map(p => ({
                    project_id: p.project_id,
                    name: p.name,
                    slug: p.slug,
                    description: p.description || '',
                    total_received: parseFloat(p.total_received || 0),
                    total_expenses: parseFloat(p.total_expenses || 0),
                    remaining_balance: parseFloat(p.remaining_balance || 0)
                })),
                computed_aggregations: {
                    total_expenses_count: mappedExpenses.length,
                    total_contributions_count: mappedContributions.length,
                    expenses_by_category: expensesByCategory,
                    expenses_by_month: expensesByMonth,
                    contributions_by_method: contributionsByMethod
                }
            },
            transactions: {
                expenses_metadata: {
                    description: "खर्चांची यादी. 'expense_date' म्हणजे प्रत्यक्ष खरेदीची तारीख, 'created_at' म्हणजे सिस्टीममधील नोंद तारीख.",
                    field_guide: {
                        expense_date: "खरेदीची प्रत्यक्ष तारीख (YYYY-MM-DD)",
                        amount: "खर्च झालेली रक्कम (₹)",
                        category: "खर्चाचा प्रकार / कॅटेगरी",
                        payment_status: "पेमेंट गेटवे / बँक ट्रान्सफर स्थिती (उदा. success, pending, failed)",
                        overall_status: "अंतर्गत ऑडिट मंजुरी स्थिती (approved, pending, paid, rejected)",
                        payment_mode: "खर्चाचे माध्यम (Online, Cash, Bank Transfer)"
                    }
                },
                expenses: mappedExpenses,
                contributions_metadata: {
                    description: "देणगीदारांकडून जमा झालेली रक्कम व देणग्यांची यादी."
                },
                contributions: mappedContributions
            },
            anomaly_and_verification_data: {
                description: "AI पावती तपासणी (OCR), डिलिव्हरी फोटो पडताळणी, आणि संशयित व्यवहारांची (Anomalies) यादी.",
                verified_proofs_data: verifiedProofs.map(vp => ({
                    ...vp,
                    information: safeJsonParse(vp.information)
                })),
                verified_delivery_data: verifiedDeliveries.map(vd => ({
                    ...vd,
                    ai_analysis: safeJsonParse(vd.ai_analysis)
                })),
                delivery_proofs: mappedDeliveryProofs,
                anomaly_detections: anomalies.map(an => ({
                    ...an,
                    proof_details: safeJsonParse(an.proof_details)
                }))
            },
            public_announcements: announcements,
            active_disputes: reports
        };
    } finally {
        connection.release();
    }
};