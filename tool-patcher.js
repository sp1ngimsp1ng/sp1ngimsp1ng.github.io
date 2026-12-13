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

    function readU32LE(bytes, offset) {
        if (offset + 4 > bytes.length) throw new Error('Unexpected EOF reading u32');
        return (
            (bytes[offset]) |
            (bytes[offset + 1] << 8) |
            (bytes[offset + 2] << 16) |
            (bytes[offset + 3] << 24)
        ) >>> 0;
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
                // SourceRead
                for (let i = 0; i < length; i++) {
                    target[outputOffset] = outputOffset < romBytes.length ? romBytes[outputOffset] : 0;
                    outputOffset++;
                }
            } else if (action === 1) {
                // TargetRead
                if (state.offset + length > footerStart) throw new Error('BPS TargetRead overflow');
                target.set(patchBytes.subarray(state.offset, state.offset + length), outputOffset);
                state.offset += length;
                outputOffset += length;
            } else if (action === 2) {
                // SourceCopy (signed delta)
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
                // TargetCopy (signed delta)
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

            if (fmt === 'xdelta') {
                const isVcdiff =
                    patchBytes.length >= 4 &&
                    patchBytes[0] === 0xD6 &&
                    patchBytes[1] === 0xC3 &&
                    patchBytes[2] === 0xC4;
                metaEl.textContent = `XDELTA/VCDIFF (${patchBytes.length} B) • Header valid: ${isVcdiff ? 'yes' : 'check'}`;
                statusEl.textContent =
                    'XDELTA/VCDIFF requires xdelta3 native/WASM window decoding; use CLI (xdelta3 -d -s rom patch out) or IPS/BPS/UPS here.';
                statusEl.className =
                    'p-2.5 rounded-xl bg-black/50 border border-amber-500/40 text-xs font-mono text-amber-300';
                return;
            }

            let result;
            if (fmt === 'ips') {
                result = applyIps(romBytes, patchBytes);
            } else if (fmt === 'bps') {
                result = applyBps(romBytes, patchBytes);
            } else if (fmt === 'ups') {
                result = applyUps(romBytes, patchBytes);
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
