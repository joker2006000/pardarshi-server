const configuredValue = process.env.ANOMALY_VERIFICATION_ENABLED ||
    process.env.IMAGE_FORENSICS_ENABLED ||
    'on';

module.exports = !['off', 'false', '0'].includes(configuredValue.trim().toLowerCase());
