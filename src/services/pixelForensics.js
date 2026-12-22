const sharp = require('sharp');

const MAX_IMAGE_PIXELS = 30000000;
const JPEG_SIGNATURE = [0xff, 0xd8, 0xff];

const isJpegBuffer = (buffer) =>
    Buffer.isBuffer(buffer) &&
    buffer.length >= JPEG_SIGNATURE.length &&
    JPEG_SIGNATURE.every((byte, index) => buffer[index] === byte);

const luminanceAt = (raw, index, channels) => {
    if (channels === 1) return raw[index];
    return 0.299 * raw[index] + 0.587 * raw[index + 1] + 0.114 * raw[index + 2];
};

const average = (values) =>
    values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : 0;

const standardDeviation = (values, mean = average(values)) => {
    if (values.length === 0) return 0;
    const variance = average(values.map(value => (value - mean) ** 2));
    return Math.sqrt(variance);
};

const readRgb = async (buffer) => {
    const { data, info } = await sharp(buffer, { limitInputPixels: MAX_IMAGE_PIXELS })
        .removeAlpha()
        .toColourspace('srgb')
        .raw()
        .toBuffer({ resolveWithObject: true });
    if (info.channels !== 3) throw new Error('JPEG RGB decoding did not return three channels.');
    return { data, width: info.width, height: info.height };
};

const readGrayscale = async (buffer) => {
    const { data, info } = await sharp(buffer, { limitInputPixels: MAX_IMAGE_PIXELS })
        .greyscale()
        .raw()
        .toBuffer({ resolveWithObject: true });
    return { data, width: info.width, height: info.height };
};

const isBlankBlock = (gray, width, xStart, yStart, blockWidth, blockHeight, threshold) => {
    let minimum = 255;
    let maximum = 0;
    for (let y = yStart; y < yStart + blockHeight; y += 1) {
        for (let x = xStart; x < xStart + blockWidth; x += 1) {
            const value = gray[y * width + x];
            if (value < minimum) minimum = value;
            if (value > maximum) maximum = value;
        }
    }
    return maximum - minimum < threshold;
};

const analyzeElaQuality = (sourceRgb, compressedRgb, gray, width, height, quality) => {
    const blockDifferences = [];
    for (let yStart = 0; yStart < height; yStart += 16) {
        const blockHeight = Math.min(16, height - yStart);
        for (let xStart = 0; xStart < width; xStart += 16) {
            const blockWidth = Math.min(16, width - xStart);
            if (isBlankBlock(gray, width, xStart, yStart, blockWidth, blockHeight, 35)) continue;

            let minimum = 255;
            let maximum = 0;
            let darkPixels = 0;
            let brightPixels = 0;
            let difference = 0;
            let pixelCount = 0;
            for (let y = yStart; y < yStart + blockHeight; y += 1) {
                for (let x = xStart; x < xStart + blockWidth; x += 1) {
                    const pixelIndex = y * width + x;
                    const rgbIndex = pixelIndex * 3;
                    const luminance = gray[pixelIndex];
                    if (luminance < minimum) minimum = luminance;
                    if (luminance > maximum) maximum = luminance;
                    if (luminance <= 40) darkPixels += 1;
                    if (luminance >= 215) brightPixels += 1;
                    difference += Math.abs(sourceRgb[rgbIndex] - compressedRgb[rgbIndex]);
                    difference += Math.abs(sourceRgb[rgbIndex + 1] - compressedRgb[rgbIndex + 1]);
                    difference += Math.abs(sourceRgb[rgbIndex + 2] - compressedRgb[rgbIndex + 2]);
                    pixelCount += 1;
                }
            }

            const inLogoBand = yStart + blockHeight / 2 < height * 0.15 ||
                yStart + blockHeight / 2 >= height * 0.85;
            const binaryContrast = maximum - minimum >= 220 &&
                darkPixels / pixelCount >= 0.12 &&
                brightPixels / pixelCount >= 0.12;
            if (inLogoBand && binaryContrast) continue;
            blockDifferences.push(difference / (pixelCount * 3));
        }
    }

    const mean = average(blockDifferences);
    const stdDev = standardDeviation(blockDifferences, mean);
    const outlierCount = blockDifferences.filter(value => value > mean + 3.5 * stdDev).length;
    const outlierRatio = blockDifferences.length ? outlierCount / blockDifferences.length : 0;
    return {
        quality,
        eligible_blocks: blockDifferences.length,
        outlier_blocks: outlierCount,
        outlier_ratio: outlierRatio,
        mean_difference: mean,
        std_deviation: stdDev,
        suspicious: outlierCount > 0 && outlierRatio < 0.15
    };
};

const analyzeEla = async (fileBuffer, sourceRgb, gray, width, height) => {
    const qualityResults = [];
    for (const quality of [60, 75, 90]) {
        let recompressedBuffer = null;
        let compressedRgb = null;
        try {
            recompressedBuffer = await sharp(fileBuffer, { limitInputPixels: MAX_IMAGE_PIXELS })
                .jpeg({ quality })
                .toBuffer();
            const decoded = await readRgb(recompressedBuffer);
            compressedRgb = decoded.data;
            if (decoded.width !== width || decoded.height !== height) {
                throw new Error('ELA recompression changed the JPEG dimensions.');
            }
            qualityResults.push(
                analyzeElaQuality(sourceRgb, compressedRgb, gray, width, height, quality)
            );
        } finally {
            recompressedBuffer = null;
            compressedRgb = null;
        }
    }
    return {
        quality_results: qualityResults,
        suspicious: qualityResults.filter(result => result.suspicious).length >= 2
    };
};

const analyzeNoiseResidual = async (fileBuffer, gray, width, height) => {
    let residual = null;
    try {
        residual = await sharp(fileBuffer, { limitInputPixels: MAX_IMAGE_PIXELS })
            .greyscale()
            .median(3)
            .raw()
            .toBuffer();
        const noiseStandardDeviations = [];
        for (let yStart = 0; yStart < height; yStart += 32) {
            const blockHeight = Math.min(32, height - yStart);
            for (let xStart = 0; xStart < width; xStart += 32) {
                const blockWidth = Math.min(32, width - xStart);
                if (isBlankBlock(gray, width, xStart, yStart, blockWidth, blockHeight, 35)) continue;

                let sum = 0;
                let sumSquares = 0;
                let count = 0;
                for (let y = yStart; y < yStart + blockHeight; y += 1) {
                    for (let x = xStart; x < xStart + blockWidth; x += 1) {
                        const index = y * width + x;
                        const noise = Math.abs(gray[index] - residual[index]);
                        sum += noise;
                        sumSquares += noise * noise;
                        count += 1;
                    }
                }
                const mean = sum / count;
                noiseStandardDeviations.push(
                    Math.sqrt(Math.max(0, sumSquares / count - mean * mean))
                );
            }
        }

        const mean = average(noiseStandardDeviations);
        const stdDev = standardDeviation(noiseStandardDeviations, mean);
        const outlierCount = noiseStandardDeviations.filter(
            value => Math.abs(value - mean) > 3.5 * stdDev
        ).length;
        return {
            eligible_blocks: noiseStandardDeviations.length,
            outlier_blocks: outlierCount,
            mean_block_noise_std_dev: mean,
            block_noise_std_deviation: stdDev,
            suspicious: outlierCount >= 4
        };
    } finally {
        residual = null;
    }
};

const measureBlockArtifactGrid = (gray, width, height) => {
    let boundarySum = 0;
    let boundaryCount = 0;
    let offGridSum = 0;
    let offGridCount = 0;

    for (let y = 0; y < height; y += 1) {
        for (let x = 1; x < width; x += 1) {
            const difference = Math.abs(gray[y * width + x] - gray[y * width + x - 1]);
            const previousIndex = x - 1;
            if (previousIndex % 8 === 7) {
                boundarySum += difference;
                boundaryCount += 1;
            } else if (previousIndex % 8 === 3) {
                offGridSum += difference;
                offGridCount += 1;
            }
        }
    }
    for (let y = 1; y < height; y += 1) {
        for (let x = 0; x < width; x += 1) {
            const difference = Math.abs(gray[y * width + x] - gray[(y - 1) * width + x]);
            const previousIndex = y - 1;
            if (previousIndex % 8 === 7) {
                boundarySum += difference;
                boundaryCount += 1;
            } else if (previousIndex % 8 === 3) {
                offGridSum += difference;
                offGridCount += 1;
            }
        }
    }
    const boundaryMean = boundaryCount ? boundarySum / boundaryCount : 0;
    const offGridMean = offGridCount ? offGridSum / offGridCount : 0;
    return {
        boundary_mean_gradient: boundaryMean,
        off_grid_mean_gradient: offGridMean,
        bag_strength: offGridMean > 0 ? boundaryMean / offGridMean : null
    };
};

const countDistantPairs = (positions, width) => {
    const cellSize = 40;
    const nearbyDistanceSquared = cellSize * cellSize;
    const cells = new Map();
    let nearbyPairs = 0;

    for (const position of positions) {
        const x = position % width;
        const y = Math.floor(position / width);
        const cellX = Math.floor(x / cellSize);
        const cellY = Math.floor(y / cellSize);
        for (let offsetY = -1; offsetY <= 1; offsetY += 1) {
            for (let offsetX = -1; offsetX <= 1; offsetX += 1) {
                const neighbors = cells.get(`${cellX + offsetX},${cellY + offsetY}`) || [];
                for (const neighbor of neighbors) {
                    const neighborX = neighbor % width;
                    const neighborY = Math.floor(neighbor / width);
                    const dx = x - neighborX;
                    const dy = y - neighborY;
                    if (dx * dx + dy * dy <= nearbyDistanceSquared) nearbyPairs += 1;
                }
            }
        }
        const key = `${cellX},${cellY}`;
        if (!cells.has(key)) cells.set(key, []);
        cells.get(key).push(position);
    }

    return positions.length * (positions.length - 1) / 2 - nearbyPairs;
};

const analyzeCopyMove = async (fileBuffer, width) => {
    let resized = null;
    try {
        const resizedWidth = Math.min(width, 800);
        const { data, info } = await sharp(fileBuffer, { limitInputPixels: MAX_IMAGE_PIXELS })
            .greyscale()
            .resize({ width: resizedWidth, withoutEnlargement: true })
            .raw()
            .toBuffer({ resolveWithObject: true });
        resized = data;
        const signatures = new Map();
        let totalTexturedBlocks = 0;

        for (let yStart = 0; yStart + 24 <= info.height; yStart += 12) {
            for (let xStart = 0; xStart + 24 <= info.width; xStart += 12) {
                let minimum = 255;
                let maximum = 0;
                for (let y = yStart; y < yStart + 24; y += 1) {
                    for (let x = xStart; x < xStart + 24; x += 1) {
                        const value = resized[y * info.width + x];
                        if (value < minimum) minimum = value;
                        if (value > maximum) maximum = value;
                    }
                }
                if (maximum - minimum < 40) continue;
                totalTexturedBlocks += 1;

                let signature = '';
                for (let sampleY = 0; sampleY < 4; sampleY += 1) {
                    for (let sampleX = 0; sampleX < 4; sampleX += 1) {
                        const x = xStart + Math.floor((sampleX + 0.5) * 24 / 4);
                        const y = yStart + Math.floor((sampleY + 0.5) * 24 / 4);
                        signature += Math.floor(resized[y * info.width + x] / 16).toString(16);
                    }
                }
                if (!signatures.has(signature)) signatures.set(signature, []);
                signatures.get(signature).push(yStart * info.width + xStart);
            }
        }

        let clonePairs = 0;
        for (const positions of signatures.values()) {
            if (positions.length > 1) clonePairs += countDistantPairs(positions, info.width);
        }
        const clonePairRatio = totalTexturedBlocks ? clonePairs / totalTexturedBlocks : 0;
        return {
            width: info.width,
            height: info.height,
            block_size: 24,
            step: 12,
            total_textured_blocks: totalTexturedBlocks,
            clone_pairs: clonePairs,
            clone_pair_ratio: clonePairRatio,
            suspicious: totalTexturedBlocks >= 50 && clonePairRatio > 0.08
        };
    } finally {
        resized = null;
    }
};

exports.analyzeJpeg = async (fileBuffer) => {
    if (!isJpegBuffer(fileBuffer)) {
        return { status: 'skipped', reason: 'File content is not JPEG.' };
    }

    let sourceRgb = null;
    let gray = null;
    try {
        const metadata = await sharp(fileBuffer, { limitInputPixels: MAX_IMAGE_PIXELS }).metadata();
        if (!metadata.width || !metadata.height) throw new Error('JPEG dimensions are unavailable.');
        if (metadata.width * metadata.height > MAX_IMAGE_PIXELS) {
            throw new Error(`JPEG exceeds the ${MAX_IMAGE_PIXELS}-pixel forensics limit.`);
        }

        const rgbImage = await readRgb(fileBuffer);
        sourceRgb = rgbImage.data;
        const grayImage = await readGrayscale(fileBuffer);
        gray = grayImage.data;
        if (rgbImage.width !== metadata.width || rgbImage.height !== metadata.height ||
            grayImage.width !== metadata.width || grayImage.height !== metadata.height) {
            throw new Error('Decoded JPEG dimensions are inconsistent.');
        }

        const ela = await analyzeEla(
            fileBuffer, sourceRgb, gray, metadata.width, metadata.height
        );
        const noiseResidual = await analyzeNoiseResidual(
            fileBuffer, gray, metadata.width, metadata.height
        );
        const blockArtifactGrid = measureBlockArtifactGrid(gray, metadata.width, metadata.height);
        const copyMoveCandidate = await analyzeCopyMove(fileBuffer, metadata.width);
        const candidateIndicators = [];
        if (ela.suspicious) candidateIndicators.push('ELA_LOCALIZED_OUTLIERS');
        if (noiseResidual.suspicious) candidateIndicators.push('NOISE_RESIDUAL_OUTLIERS');
        if (copyMoveCandidate.suspicious) candidateIndicators.push('COPY_MOVE_PATTERN');

        const indicators = candidateIndicators.length >= 2 ? candidateIndicators : [];
        const copyMove = {
            ...copyMoveCandidate,
            candidate_detected: copyMoveCandidate.suspicious,
            suspicious: copyMoveCandidate.suspicious &&
                (ela.suspicious || noiseResidual.suspicious)
        };
        copyMove.suspicious = copyMove.suspicious && indicators.length >= 2;

        return {
            status: 'completed',
            width: metadata.width,
            height: metadata.height,
            ela,
            noise_residual: noiseResidual,
            block_artifact_grid: blockArtifactGrid,
            copy_move: copyMove,
            candidate_indicators: candidateIndicators,
            indicators,
            suspicious: indicators.length >= 2
        };
    } finally {
        sourceRgb = null;
        gray = null;
    }
};
