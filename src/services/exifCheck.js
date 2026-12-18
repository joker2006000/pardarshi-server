const exifr = require('exifr');

const editingSoftwarePatterns = [
    { name: 'Photoshop', pattern: /photoshop/i },
    { name: 'Canva', pattern: /canva/i },
    { name: 'GIMP', pattern: /\bgimp\b/i },
    { name: 'PicsArt', pattern: /picsart/i },
    { name: 'Snapseed', pattern: /snapseed/i },
    { name: 'Lightroom', pattern: /lightroom/i },
    { name: 'Pixlr', pattern: /pixlr/i },
    { name: 'Photopea', pattern: /photopea/i },
    { name: 'Facetune', pattern: /facetune/i }
];

const tagKey = (key) => String(key).split(':').pop().toLowerCase();

const flattenValues = (value, output = []) => {
    if (value instanceof Date) {
        output.push(value.toISOString());
    } else if (typeof value === 'string' || typeof value === 'number') {
        output.push(String(value).trim());
    } else if (Array.isArray(value)) {
        for (const item of value) flattenValues(item, output);
    } else if (value && typeof value === 'object') {
        if (Object.prototype.hasOwnProperty.call(value, 'value')) {
            flattenValues(value.value, output);
        } else {
            for (const item of Object.values(value)) flattenValues(item, output);
        }
    }
    return output.filter(Boolean);
};

const findTagValues = (metadata, targetTag) => {
    const values = [];
    const seen = new WeakSet();
    const visit = (value) => {
        if (!value || typeof value !== 'object' || seen.has(value)) return;
        seen.add(value);
        if (Array.isArray(value)) {
            for (const item of value) visit(item);
            return;
        }
        for (const [key, item] of Object.entries(value)) {
            if (tagKey(key) === targetTag.toLowerCase()) flattenValues(item, values);
            visit(item);
        }
    };
    visit(metadata);
    return [...new Set(values)];
};

const parseMetadataDate = (value) => {
    const text = String(value || '').trim();
    const exifDate = text.match(/^(\d{4})[:/-](\d{2})[:/-](\d{2})[ T](\d{2}):(\d{2}):(\d{2})/);
    if (exifDate) {
        const [, year, month, day, hour, minute, second] = exifDate;
        return Date.UTC(
            Number(year),
            Number(month) - 1,
            Number(day),
            Number(hour),
            Number(minute),
            Number(second)
        );
    }
    const timestamp = Date.parse(text);
    return Number.isFinite(timestamp) ? timestamp : null;
};

const analyzeMetadata = (metadata) => {
    const softwareTags = ['Software', 'CreatorTool']
        .flatMap(tag => findTagValues(metadata, tag).map(value => ({ tag, value })));
    const softwareValues = [...new Set(softwareTags.map(item => item.value))];
    const knownEditingSoftware = editingSoftwarePatterns
        .filter(item => softwareValues.some(value => item.pattern.test(value)))
        .map(item => item.name);

    const captureDate = findTagValues(metadata, 'DateTimeOriginal')[0] || '';
    const modifyDate = findTagValues(metadata, 'ModifyDate')[0] || '';
    const captureTimestamp = parseMetadataDate(captureDate);
    const modifyTimestamp = parseMetadataDate(modifyDate);
    const dateTimeMismatch = captureTimestamp !== null && modifyTimestamp !== null
        ? Math.abs(captureTimestamp - modifyTimestamp) > 1000
        : null;
    const cameraTags = ['Make', 'Model', 'DateTimeOriginal', 'LensModel'];
    const cameraExifPresent = cameraTags.some(tag => findTagValues(metadata, tag).length > 0);
    const findings = [];

    if (knownEditingSoftware.length > 0) findings.push('KNOWN_EDITING_SOFTWARE');
    if (dateTimeMismatch === true) findings.push('CAPTURE_MODIFY_DATE_MISMATCH');
    if (!cameraExifPresent) findings.push('CAMERA_EXIF_MISSING_WEAK_SIGNAL');

    return {
        status: 'completed',
        software_tags: softwareTags,
        known_editing_software: knownEditingSoftware,
        date_time_original: captureDate,
        modify_date: modifyDate,
        date_time_mismatch: dateTimeMismatch,
        camera_exif_present: cameraExifPresent,
        missing_camera_exif: !cameraExifPresent,
        missing_camera_exif_is_weak_signal: !cameraExifPresent,
        findings
    };
};

exports.analyzeMetadata = analyzeMetadata;

exports.checkExif = async (fileBuffer) => {
    if (!Buffer.isBuffer(fileBuffer) || fileBuffer.length < 3) {
        throw new TypeError('EXIF check requires a JPEG Buffer.');
    }
    if (fileBuffer[0] !== 0xff || fileBuffer[1] !== 0xd8 || fileBuffer[2] !== 0xff) {
        return { status: 'skipped', reason: 'File content is not JPEG.' };
    }

    const metadata = await exifr.parse(fileBuffer, { tiff: true, xmp: true });
    return analyzeMetadata(metadata || {});
};
