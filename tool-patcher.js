(() => {
    const romInput = document.getElementById('patch-rom-input');
    const patchInput = document.getElementById('patch-file-input');
    const formatSelect = document.getElementById('patch-format');
    const applyBtn = document.getElementById('btn-patch-apply');
    const statusEl = document.getElementById('patch-status');
    const metaEl = document.getElementById('patch-meta');

    if (!romInput || !patchInput || !formatSelect || !applyBtn || !statusEl || !metaEl) {
        return;
    }

    const CRC32_TABLE = (() => {
        const table = new Uint32Array(256);
        for (let i = 0; i < 256; i++) {
            let c = i;
            for (let k = 0; k < 8; k++) {
                c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
            }
            table[i] = c >>> 0;
        }
        return table;
    })();

    function crc32(bytes, start = 0, end = bytes.length) {
        let crc = 0xFFFFFFFF;
        for (let i = start; i < end; i++) {
            crc = CRC32_TABLE[(crc ^ bytes[i]) & 0xFF] ^ (crc >>> 8);
        }
        return (crc ^ 0xFFFFFFFF) >>> 0;
    }

    function adler32(bytes, start = 0, end = bytes.length) {
        const MOD_ADLER = 65521;
        let a = 1;
        let b = 0;
        for (let i = start; i < end; i++) {
            a = (a + bytes[i]) % MOD_ADLER;
            b = (b + a) % MOD_ADLER;
        }
        return ((b << 16) | a) >>> 0;
    }

    function readU32LE(bytes, offset) {
        if (offset + 4 > bytes.length) throw new Error('Unexpected EOF reading u32');
        return (
            (bytes[offset]) |
            (bytes[offset + 1] << 8) |
            (bytes[offset + 2] << 16) |
            (bytes[offset + 3] << 24)
        ) >>> 0;
    }

    function readU32BE(bytes, offset) {
        if (offset + 4 > bytes.length) throw new Error('Unexpected EOF reading u32 BE');
        return (
            ((bytes[offset] << 24) |
            (bytes[offset + 1] << 16) |
            (bytes[offset + 2] << 8) |
            bytes[offset + 3]) >>> 0
        );
    }

    function readU24BE(bytes, offset) {
        if (offset + 3 > bytes.length) throw new Error('Unexpected EOF reading u24');
        return ((bytes[offset] << 16) | (bytes[offset + 1] << 8) | bytes[offset + 2]) >>> 0;
    }

    function readU16BE(bytes, offset) {
        if (offset + 2 > bytes.length) throw new Error('Unexpected EOF reading u16');
        return ((bytes[offset] << 8) | bytes[offset + 1]) >>> 0;
    }

    // Variable-length integer used by BPS & UPS (little-endian base-128 with +1 bias per continuation)
    function decodeVlq(bytes, state) {
        let data = 0;
        let shift = 1;
        while (true) {
            if (state.offset >= bytes.length) {
                throw new Error('Unexpected EOF decoding VLQ');
            }
            const x = bytes[state.offset++];
            data += (x & 0x7F) * shift;
            if ((x & 0x80) !== 0) break;
            shift <<= 7;
            data += shift;
        }
        return data;
    }

    // RFC 3284 big-endian base-128 integer used by VCDIFF / XDELTA3
    function decodeVcdiffInt(bytes, state) {
        let value = 0;
        while (true) {
            if (state.offset >= bytes.length) {
                throw new Error('Unexpected EOF decoding VCDIFF integer');
            }
            const b = bytes[state.offset++];
            value = value * 128 + (b & 0x7F);
            if ((b & 0x80) === 0) break;
        }
        return value;
    }

    function detectFormat(fileName, patchBytes) {
        const lower = (fileName || '').toLowerCase();
        if (lower.endsWith('.ips')) return 'ips';
        if (lower.endsWith('.bps')) return 'bps';
        if (lower.endsWith('.ups')) return 'ups';
        if (lower.endsWith('.xdelta') || lower.endsWith('.vcdiff') || lower.endsWith('.xdelta3')) {
            return 'xdelta';
        }

        const header5 = String.fromCharCode(...patchBytes.slice(0, 5));
        if (header5 === 'PATCH') return 'ips';
        if (header5 === 'BPS1\0' || String.fromCharCode(...patchBytes.slice(0, 4)) === 'BPS1') return 'bps';
        if (String.fromCharCode(...patchBytes.slice(0, 4)) === 'UPS1') return 'ups';
        if (
            patchBytes.length >= 4 &&
            patchBytes[0] === 0xD6 &&
            patchBytes[1] === 0xC3 &&
            patchBytes[2] === 0xC4
        ) {
            return 'xdelta';
        }
        return 'auto-unknown';
    }

    function applyIps(romBytes, patchBytes) {
        const magic = String.fromCharCode(...patchBytes.slice(0, 5));
        if (magic !== 'PATCH') {
            throw new Error('Invalid IPS header (expected "PATCH")');
        }

        let offset = 5;
        let out = new Uint8Array(romBytes);

        function ensureCapacity(targetLen) {
            if (targetLen <= out.length) return;
            const next = new Uint8Array(targetLen);
            next.set(out);
            out = next;
        }

        while (offset + 3 <= patchBytes.length) {
            const marker = String.fromCharCode(...patchBytes.slice(offset, offset + 3));
            if (marker === 'EOF') {
                offset += 3;
                if (offset + 3 === patchBytes.length) {
                    const truncSize = readU24BE(patchBytes, offset);
                    out = out.slice(0, truncSize);
                }
                return { bytes: out, info: `IPS applied (${out.length} bytes)` };
            }

            const recOffset = readU24BE(patchBytes, offset);
            offset += 3;
            const size = readU16BE(patchBytes, offset);
            offset += 2;

            if (size === 0) {
                if (offset + 2 > patchBytes.length) throw new Error('Invalid IPS RLE record');
                const rleLen = readU16BE(patchBytes, offset);
                offset += 2;
                if (offset + 1 > patchBytes.length) throw new Error('Missing IPS RLE fill byte');
                const fillByte = patchBytes[offset++];
                ensureCapacity(recOffset + rleLen);
                out.fill(fillByte, recOffset, recOffset + rleLen);
            } else {
                if (offset + size > patchBytes.length) throw new Error('Truncated IPS data record');
                ensureCapacity(recOffset + size);
                out.set(patchBytes.subarray(offset, offset + size), recOffset);
                offset += size;
            }
        }

        throw new Error('IPS patch missing EOF marker');
    }

    function applyBps(romBytes, patchBytes) {
        if (patchBytes.length < 12) throw new Error('BPS patch too short');
        const magic = String.fromCharCode(...patchBytes.slice(0, 4));
        if (magic !== 'BPS1') throw new Error('Invalid BPS magic (expected "BPS1")');

        const patchCrcExpected = readU32LE(patchBytes, patchBytes.length - 4);
        const patchCrcActual = crc32(patchBytes, 0, patchBytes.length - 4);
        if (patchCrcExpected !== patchCrcActual) {
            throw new Error('BPS patch checksum (CRC32) mismatch');
        }

        const sourceCrcExpected = readU32LE(patchBytes, patchBytes.length - 12);
        const targetCrcExpected = readU32LE(patchBytes, patchBytes.length - 8);
        const sourceCrcActual = crc32(romBytes);
        if (sourceCrcExpected !== sourceCrcActual) {
            throw new Error(
                `Source ROM CRC32 mismatch (expected ${sourceCrcExpected.toString(16).padStart(8, '0')}, got ${sourceCrcActual.toString(16).padStart(8, '0')})`
            );
        }

        const state = { offset: 4 };
        const sourceSize = decodeVlq(patchBytes, state);
        const targetSize = decodeVlq(patchBytes, state);
        const metaSize = decodeVlq(patchBytes, state);
        state.offset += metaSize;

        if (sourceSize !== romBytes.length) {
            throw new Error(`Source ROM size mismatch (${romBytes.length} vs ${sourceSize})`);
        }

        const target = new Uint8Array(targetSize);
        let outputOffset = 0;
        let sourceRelOffset = 0;
        let targetRelOffset = 0;
        const footerStart = patchBytes.length - 12;

        while (state.offset < footerStart) {
            const cmd = decodeVlq(patchBytes, state);
            const action = cmd & 3;
            const length = (cmd >>> 2) + 1;

            if (action === 0) {
                for (let i = 0; i < length; i++) {
                    target[outputOffset] = outputOffset < romBytes.length ? romBytes[outputOffset] : 0;
                    outputOffset++;
                }
            } else if (action === 1) {
                if (state.offset + length > footerStart) throw new Error('BPS TargetRead overflow');
                target.set(patchBytes.subarray(state.offset, state.offset + length), outputOffset);
                state.offset += length;
                outputOffset += length;
            } else if (action === 2) {
                const rawOffset = decodeVlq(patchBytes, state);
                const sign = (rawOffset & 1) ? -1 : 1;
                sourceRelOffset += sign * (rawOffset >>> 1);
                if (sourceRelOffset < 0 || sourceRelOffset + length > romBytes.length) {
                    throw new Error('BPS SourceCopy out of bounds');
                }
                target.set(romBytes.subarray(sourceRelOffset, sourceRelOffset + length), outputOffset);
                outputOffset += length;
                sourceRelOffset += length;
            } else if (action === 3) {
                const rawOffset = decodeVlq(patchBytes, state);
                const sign = (rawOffset & 1) ? -1 : 1;
                targetRelOffset += sign * (rawOffset >>> 1);
                if (targetRelOffset < 0 || targetRelOffset >= outputOffset) {
                    throw new Error('BPS TargetCopy out of bounds');
                }
                for (let i = 0; i < length; i++) {
                    target[outputOffset] = target[targetRelOffset + i];
                    outputOffset++;
                }
                targetRelOffset += length;
            }
        }

        const targetCrcActual = crc32(target);
        if (targetCrcExpected !== targetCrcActual) {
            throw new Error('Patched output CRC32 mismatch');
        }

        return { bytes: target, info: `BPS verified & applied (${target.length} bytes)` };
    }

    function applyUps(romBytes, patchBytes) {
        if (patchBytes.length < 16) throw new Error('UPS patch too short');
        const magic = String.fromCharCode(...patchBytes.slice(0, 4));
        if (magic !== 'UPS1') throw new Error('Invalid UPS magic (expected "UPS1")');

        const patchCrcExpected = readU32LE(patchBytes, patchBytes.length - 4);
        const patchCrcActual = crc32(patchBytes, 0, patchBytes.length - 4);
        if (patchCrcExpected !== patchCrcActual) {
            throw new Error('UPS patch checksum (CRC32) mismatch');
        }

        const sourceCrcExpected = readU32LE(patchBytes, patchBytes.length - 12);
        const targetCrcExpected = readU32LE(patchBytes, patchBytes.length - 8);
        const sourceCrcActual = crc32(romBytes);
        if (sourceCrcExpected !== sourceCrcActual) {
            throw new Error(
                `Source ROM CRC32 mismatch (expected ${sourceCrcExpected.toString(16).padStart(8, '0')}, got ${sourceCrcActual.toString(16).padStart(8, '0')})`
            );
        }

        const state = { offset: 4 };
        const sourceSize = decodeVlq(patchBytes, state);
        const targetSize = decodeVlq(patchBytes, state);

        if (sourceSize !== romBytes.length) {
            throw new Error(`Source ROM size mismatch (${romBytes.length} vs ${sourceSize})`);
        }

        const out = new Uint8Array(targetSize);
        const minLen = Math.min(sourceSize, targetSize);
        for (let i = 0; i < minLen; i++) {
            out[i] = romBytes[i];
        }

        let pos = 0;
        const bodyEnd = patchBytes.length - 12;

        while (state.offset < bodyEnd) {
            const delta = decodeVlq(patchBytes, state);
            pos += delta;

            while (state.offset < bodyEnd) {
                const xorByte = patchBytes[state.offset++];
                if (xorByte === 0) {
                    pos++;
                    break;
                }
                if (pos < out.length) {
                    out[pos] ^= xorByte;
                }
                pos++;
            }
        }

        const targetCrcActual = crc32(out);
        if (targetCrcExpected !== targetCrcActual) {
            throw new Error('Patched output CRC32 mismatch');
        }

        return { bytes: out, info: `UPS verified & applied (${out.length} bytes)` };
    }

    function buildDefaultVcdiffCodeTable() {
        // RFC 3284 Section 5.6 standard 256-entry instruction code table
        // Entry: [type1, size1, mode1, type2, size2, mode2]
        // Types: 0 = NOOP, 1 = ADD, 2 = RUN, 3 = COPY
        const table = new Array(256);
        let idx = 0;

        // 0: RUN size 0
        table[idx++] = [2, 0, 0, 0, 0, 0];

        // 1..18: ADD size 0..17
        for (let size = 0; size <= 17; size++) {
            table[idx++] = [1, size, 0, 0, 0, 0];
        }

        // 19..162: COPY mode 0..8, size 0, 4..18
        for (let mode = 0; mode <= 8; mode++) {
            table[idx++] = [3, 0, mode, 0, 0, 0];
            for (let size = 4; size <= 18; size++) {
                table[idx++] = [3, size, mode, 0, 0, 0];
            }
        }

        // 163..234: ADD size 1..4 + COPY mode 0..5, size 4..6
        for (let mode = 0; mode <= 5; mode++) {
            for (let addSize = 1; addSize <= 4; addSize++) {
                for (let copySize = 4; copySize <= 6; copySize++) {
                    table[idx++] = [1, addSize, 0, 3, copySize, mode];
                }
            }
        }

        // 235..246: ADD size 1..4 + COPY mode 6..8, size 4
        for (let mode = 6; mode <= 8; mode++) {
            for (let addSize = 1; addSize <= 4; addSize++) {
                table[idx++] = [1, addSize, 0, 3, 4, mode];
            }
        }

        // 247..255: COPY mode 0..8, size 4 + ADD size 1
        for (let mode = 0; mode <= 8; mode++) {
            table[idx++] = [3, 4, mode, 1, 1, 0];
        }

        return table;
    }

    const DEFAULT_VCDIFF_TABLE = buildDefaultVcdiffCodeTable();

    function applyXdelta(romBytes, patchBytes) {
        if (patchBytes.length < 5) throw new Error('XDELTA/VCDIFF patch too short');
        if (patchBytes[0] !== 0xD6 || patchBytes[1] !== 0xC3 || patchBytes[2] !== 0xC4) {
            throw new Error('Invalid VCDIFF/XDELTA header magic (expected D6 C3 C4)');
        }

        const version = patchBytes[3];
        if (version !== 0x00 && version !== 0x53) {
            throw new Error(`Unsupported VCDIFF version byte: 0x${version.toString(16)}`);
        }

        const hdrIndicator = patchBytes[4];
        const VCD_DECOMPRESS = 0x01;
        const VCD_CODETABLE = 0x02;
        const VCD_APPHEADER = 0x04;

        if ((hdrIndicator & VCD_DECOMPRESS) !== 0) {
            throw new Error('Secondary compressor in VCDIFF header is not supported');
        }
        if ((hdrIndicator & VCD_CODETABLE) !== 0) {
            throw new Error('Custom VCDIFF code tables are not supported');
        }

        const state = { offset: 5 };

        if ((hdrIndicator & VCD_APPHEADER) !== 0) {
            const appHeaderLen = decodeVcdiffInt(patchBytes, state);
            if (state.offset + appHeaderLen > patchBytes.length) {
                throw new Error('Truncated VCDIFF application header');
            }
            state.offset += appHeaderLen;
        }

        const VCD_SOURCE = 0x01;
        const VCD_TARGET = 0x02;
        const VCD_ADLER32 = 0x04;

        const VCD_INST_COMPRESS = 0x01;
        const VCD_DATA_COMPRESS = 0x02;
        const VCD_ADDR_COMPRESS = 0x04;

        const VCD_SELF = 0;
        const VCD_HERE = 1;

        const outputChunks = [];
        let totalOutputSize = 0;
        let windowCount = 0;

        while (state.offset < patchBytes.length) {
            const winIndicator = patchBytes[state.offset++];
            let sourceSegmentLen = 0;
            let sourceSegmentPos = 0;
            let hasSource = false;
            let hasTarget = false;

            if ((winIndicator & VCD_SOURCE) !== 0) {
                hasSource = true;
                sourceSegmentLen = decodeVcdiffInt(patchBytes, state);
                sourceSegmentPos = decodeVcdiffInt(patchBytes, state);
                if (sourceSegmentPos + sourceSegmentLen > romBytes.length) {
                    throw new Error('VCDIFF source window exceeds source ROM size');
                }
            } else if ((winIndicator & VCD_TARGET) !== 0) {
                hasTarget = true;
                sourceSegmentLen = decodeVcdiffInt(patchBytes, state);
                sourceSegmentPos = decodeVcdiffInt(patchBytes, state);
            }

            const deltaEncodingLen = decodeVcdiffInt(patchBytes, state);
            const deltaStart = state.offset;
            const deltaEnd = deltaStart + deltaEncodingLen;
            if (deltaEnd > patchBytes.length) {
                throw new Error('Truncated VCDIFF window delta encoding');
            }

            const targetWindowLen = decodeVcdiffInt(patchBytes, state);
            const deltaIndicator = patchBytes[state.offset++];
            if (
                (deltaIndicator & (VCD_INST_COMPRESS | VCD_DATA_COMPRESS | VCD_ADDR_COMPRESS)) !== 0
            ) {
                throw new Error('Compressed VCDIFF window sections are not supported');
            }

            const dataSectionLen = decodeVcdiffInt(patchBytes, state);
            const instSectionLen = decodeVcdiffInt(patchBytes, state);
            const addrSectionLen = decodeVcdiffInt(patchBytes, state);

            let expectedAdler = null;
            if ((winIndicator & VCD_ADLER32) !== 0) {
                expectedAdler = readU32BE(patchBytes, state.offset);
                state.offset += 4;
            }

            const dataStart = state.offset;
            const instStart = dataStart + dataSectionLen;
            const addrStart = instStart + instSectionLen;
            const addrEnd = addrStart + addrSectionLen;

            if (addrEnd > deltaEnd) {
                throw new Error('VCDIFF window section bounds exceed delta length');
            }

            let dataPtr = dataStart;
            const instState = { offset: instStart };
            const addrState = { offset: addrStart };

            // Near & Same caches per RFC 3284 Section 5.3
            const sNear = 4;
            const sSame = 3;
            const near = new Int32Array(sNear);
            let nextSlot = 0;
            const same = new Int32Array(sSame * 256);

            function updateCache(addr) {
                near[nextSlot] = addr;
                nextSlot = (nextSlot + 1) % sNear;
                same[addr % (sSame * 256)] = addr;
            }

            function decodeAddress(here, mode) {
                let addr;
                if (mode === VCD_SELF) {
                    addr = decodeVcdiffInt(patchBytes, addrState);
                } else if (mode === VCD_HERE) {
                    addr = here - decodeVcdiffInt(patchBytes, addrState);
                } else if (mode >= 2 && mode < 2 + sNear) {
                    addr = near[mode - 2] + decodeVcdiffInt(patchBytes, addrState);
                } else {
                    const m = mode - (2 + sNear);
                    if (addrState.offset >= addrEnd) {
                        throw new Error('Unexpected EOF reading VCDIFF SAME address byte');
                    }
                    const b = patchBytes[addrState.offset++];
                    addr = same[m * 256 + b];
                }
                updateCache(addr);
                return addr;
            }

            // Build prior output view if VCD_TARGET is referenced
            let priorOutput = null;
            if (hasTarget) {
                priorOutput = new Uint8Array(totalOutputSize);
                let off = 0;
                for (let i = 0; i < outputChunks.length; i++) {
                    priorOutput.set(outputChunks[i], off);
                    off += outputChunks[i].length;
                }
                if (sourceSegmentPos + sourceSegmentLen > priorOutput.length) {
                    throw new Error('VCDIFF target window exceeds already decoded output');
                }
            }

            const targetWindow = new Uint8Array(targetWindowLen);
            let targetPos = 0;

            function executeOp(opType, opSize, opMode) {
                if (opType === 0) return; // NOOP

                let size = opSize;
                if (size === 0) {
                    size = decodeVcdiffInt(patchBytes, instState);
                }

                if (targetPos + size > targetWindowLen) {
                    throw new Error('VCDIFF instruction writes past target window');
                }

                if (opType === 1) {
                    // ADD
                    if (dataPtr + size > instStart) {
                        throw new Error('VCDIFF ADD reads past data section');
                    }
                    targetWindow.set(patchBytes.subarray(dataPtr, dataPtr + size), targetPos);
                    dataPtr += size;
                    targetPos += size;
                } else if (opType === 2) {
                    // RUN
                    if (dataPtr + 1 > instStart) {
                        throw new Error('VCDIFF RUN reads past data section');
                    }
                    const fillByte = patchBytes[dataPtr++];
                    targetWindow.fill(fillByte, targetPos, targetPos + size);
                    targetPos += size;
                } else if (opType === 3) {
                    // COPY
                    const here = sourceSegmentLen + targetPos;
                    const addr = decodeAddress(here, opMode);
                    if (addr < 0 || addr + size > sourceSegmentLen + targetPos) {
                        throw new Error(`VCDIFF COPY address out of bounds (${addr})`);
                    }

                    for (let i = 0; i < size; i++) {
                        const srcIdx = addr + i;
                        if (srcIdx < sourceSegmentLen) {
                            if (hasSource) {
                                targetWindow[targetPos++] = romBytes[sourceSegmentPos + srcIdx];
                            } else if (hasTarget) {
                                targetWindow[targetPos++] = priorOutput[sourceSegmentPos + srcIdx];
                            } else {
                                throw new Error('VCDIFF COPY references source without source/target window');
                            }
                        } else {
                            targetWindow[targetPos++] = targetWindow[srcIdx - sourceSegmentLen];
                        }
                    }
                }
            }

            while (instState.offset < addrStart) {
                const opcode = patchBytes[instState.offset++];
                const entry = DEFAULT_VCDIFF_TABLE[opcode];
                executeOp(entry[0], entry[1], entry[2]);
                executeOp(entry[3], entry[4], entry[5]);
            }

            if (targetPos !== targetWindowLen) {
                throw new Error(
                    `VCDIFF window size mismatch (decoded ${targetPos}, expected ${targetWindowLen})`
                );
            }

            if (expectedAdler !== null) {
                const actualAdler = adler32(targetWindow);
                if (expectedAdler !== actualAdler) {
                    throw new Error(
                        `VCDIFF window Adler32 mismatch (expected ${expectedAdler.toString(16).padStart(8, '0')}, got ${actualAdler.toString(16).padStart(8, '0')})`
                    );
                }
            }

            outputChunks.push(targetWindow);
            totalOutputSize += targetWindowLen;
            windowCount++;
            state.offset = deltaEnd;
        }

        const out = new Uint8Array(totalOutputSize);
        let writeOffset = 0;
        for (let i = 0; i < outputChunks.length; i++) {
            out.set(outputChunks[i], writeOffset);
            writeOffset += outputChunks[i].length;
        }

        return {
            bytes: out,
            info: `XDELTA/VCDIFF verified & applied (${windowCount} window${windowCount === 1 ? '' : 's'}, ${out.length} bytes)`
        };
    }

    function downloadBytes(bytes, filename) {
        const blob = new Blob([bytes], { type: 'application/octet-stream' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = filename;
        document.body.appendChild(a);
        a.click();
        a.remove();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
    }

    function buildOutputName(romName, ext) {
        const dotIdx = romName.lastIndexOf('.');
        const base = dotIdx > 0 ? romName.slice(0, dotIdx) : romName;
        const origExt = dotIdx > 0 ? romName.slice(dotIdx) : '.rom';
        return `${base}.patched.${ext}${origExt}`;
    }

    applyBtn.addEventListener('click', async () => {
        const romFile = romInput.files && romInput.files[0];
        const patchFile = patchInput.files && patchInput.files[0];

        if (!romFile || !patchFile) {
            statusEl.textContent = 'Select both a source ROM and a patch file.';
            statusEl.className = 'p-2.5 rounded-xl bg-black/50 border border-rose-500/40 text-xs font-mono text-rose-300';
            return;
        }

        try {
            const [romBuf, patchBuf] = await Promise.all([
                romFile.arrayBuffer(),
                patchFile.arrayBuffer(),
            ]);
            const romBytes = new Uint8Array(romBuf);
            const patchBytes = new Uint8Array(patchBuf);

            let fmt = formatSelect.value;
            if (fmt === 'auto') {
                fmt = detectFormat(patchFile.name, patchBytes);
            }

            let result;
            if (fmt === 'ips') {
                result = applyIps(romBytes, patchBytes);
            } else if (fmt === 'bps') {
                result = applyBps(romBytes, patchBytes);
            } else if (fmt === 'ups') {
                result = applyUps(romBytes, patchBytes);
            } else if (fmt === 'xdelta') {
                result = applyXdelta(romBytes, patchBytes);
            } else {
                throw new Error('Could not detect patch format (.ips, .bps, .ups, .xdelta)');
            }

            const outName = buildOutputName(romFile.name, fmt);
            downloadBytes(result.bytes, outName);

            const outCrc = crc32(result.bytes).toString(16).padStart(8, '0');
            metaEl.textContent = `CRC32: ${outCrc} • Output: ${outName}`;
            statusEl.textContent = `${result.info} — downloaded.`;
            statusEl.className =
                'p-2.5 rounded-xl bg-black/50 border border-emerald-500/40 text-xs font-mono text-emerald-300';
        } catch (err) {
            statusEl.textContent = `Error: ${err && err.message ? err.message : String(err)}`;
            statusEl.className =
                'p-2.5 rounded-xl bg-black/50 border border-rose-500/40 text-xs font-mono text-rose-300';
        }
    });
})();
