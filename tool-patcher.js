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

    function readU24LE(bytes, offset) {
        if (offset + 3 > bytes.length) throw new Error('Unexpected EOF reading u24 LE');
        return ((bytes[offset]) | (bytes[offset + 1] << 8) | (bytes[offset + 2] << 16)) >>> 0;
    }

    function readU16BE(bytes, offset) {
        if (offset + 2 > bytes.length) throw new Error('Unexpected EOF reading u16');
        return ((bytes[offset] << 8) | bytes[offset + 1]) >>> 0;
    }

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

    function decodeVcdiffInt(bytes, state, end = bytes.length) {
        let value = 0;
        while (true) {
            if (state.offset >= end) {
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
        if (lower.endsWith('.aps')) return 'aps';
        if (
            lower.endsWith('.xdelta') ||
            lower.endsWith('.vcdiff') ||
            lower.endsWith('.xdelta3') ||
            lower.endsWith('.xd3') ||
            lower.endsWith('.delta')
        ) {
            return 'xdelta';
        }

        const header5 = String.fromCharCode(...patchBytes.slice(0, 5));
        if (header5 === 'PATCH') return 'ips';
        if (header5 === 'APS10') return 'aps';
        if (header5 === 'BPS1\0' || String.fromCharCode(...patchBytes.slice(0, 4)) === 'BPS1') return 'bps';
        if (String.fromCharCode(...patchBytes.slice(0, 4)) === 'UPS1') return 'ups';
        if (String.fromCharCode(...patchBytes.slice(0, 4)) === 'APS1') return 'aps';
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

    // Supports APS10 (N64) and APS1 (GBA) block patches (65536-byte / 0x10000 blocks)
    function applyAps(romBytes, patchBytes) {
        if (patchBytes.length < 9) throw new Error('APS patch too short');

        const magic5 = String.fromCharCode(...patchBytes.slice(0, 5));
        const magic4 = String.fromCharCode(...patchBytes.slice(0, 4));
        const BLOCK_SIZE = 0x10000;

        let isN64 = false;
        let offset = 0;
        let targetSize = 0;

        if (magic5 === 'APS10') {
            isN64 = true;
            offset = 5;
            if (patchBytes.length < 13) throw new Error('APS10 header truncated');
            targetSize = readU32LE(patchBytes, offset);
            offset += 4;
        } else if (magic4 === 'APS1') {
            isN64 = false;
            offset = 4;
            if (patchBytes.length < 8) throw new Error('APS1 header truncated');
            targetSize = readU32LE(patchBytes, offset);
            offset += 4;
        } else {
            throw new Error('Invalid APS header (expected "APS10" or "APS1")');
        }

        const finalLen = targetSize > 0 ? targetSize : romBytes.length;
        const out = new Uint8Array(finalLen);
        out.set(romBytes.subarray(0, Math.min(romBytes.length, finalLen)));

        let blockCount = 0;

        while (offset < patchBytes.length) {
            if (offset + 4 > patchBytes.length) {
                throw new Error('Truncated APS block index');
            }
            const blockIndex = isN64 ? readU32BE(patchBytes, offset) : readU32LE(patchBytes, offset);
            offset += 4;

            if (offset >= patchBytes.length) {
                throw new Error('Truncated APS block length');
            }
            const rawLen = patchBytes[offset++];
            const patchLen = rawLen === 0 ? 256 : rawLen;

            if (offset + patchLen > patchBytes.length) {
                throw new Error('Truncated APS block patch data');
            }

            const blockStart = blockIndex * BLOCK_SIZE;
            if (blockStart + patchLen > out.length) {
                throw new Error(`APS block writes past output size (${blockStart + patchLen} > ${out.length})`);
            }

            for (let i = 0; i < patchLen; i++) {
                out[blockStart + i] ^= patchBytes[offset + i];
            }

            offset += patchLen;
            blockCount++;
        }

        return {
            bytes: out,
            info: `APS (${isN64 ? 'APS10 N64' : 'APS1 GBA'}) applied (${blockCount} block${blockCount === 1 ? '' : 's'}, ${out.length} bytes)`
        };
    }

    function buildDefaultVcdiffCodeTable() {
        const table = new Array(256);
        let idx = 0;

        table[idx++] = [2, 0, 0, 0, 0, 0];

        for (let size = 0; size <= 17; size++) {
            table[idx++] = [1, size, 0, 0, 0, 0];
        }

        for (let mode = 0; mode <= 8; mode++) {
            table[idx++] = [3, 0, mode, 0, 0, 0];
            for (let size = 4; size <= 18; size++) {
                table[idx++] = [3, size, mode, 0, 0, 0];
            }
        }

        for (let mode = 0; mode <= 5; mode++) {
            for (let addSize = 1; addSize <= 4; addSize++) {
                for (let copySize = 4; copySize <= 6; copySize++) {
                    table[idx++] = [1, addSize, 0, 3, copySize, mode];
                }
            }
        }

        for (let mode = 6; mode <= 8; mode++) {
            for (let addSize = 1; addSize <= 4; addSize++) {
                table[idx++] = [1, addSize, 0, 3, 4, mode];
            }
        }

        for (let mode = 0; mode <= 8; mode++) {
            table[idx++] = [3, 4, mode, 1, 1, 0];
        }

        return table;
    }

    const DEFAULT_VCDIFF_TABLE = buildDefaultVcdiffCodeTable();

    class BitReader {
        constructor(bytes, start = 0, end = bytes.length) {
            this.bytes = bytes;
            this.pos = start;
            this.end = end;
            this.buf = 0;
            this.bitsLeft = 0;
        }

        readBit() {
            if (this.bitsLeft === 0) {
                if (this.pos >= this.end) throw new Error('Unexpected EOF reading VCDIFF bit stream');
                this.buf = this.bytes[this.pos++];
                this.bitsLeft = 8;
            }
            this.bitsLeft--;
            return (this.buf >>> this.bitsLeft) & 1;
        }

        readBits(count) {
            let val = 0;
            for (let i = 0; i < count; i++) {
                val = (val << 1) | this.readBit();
            }
            return val;
        }
    }

    function decodeFgkSection(bytes, expectedLen) {
        if (expectedLen === 0) return new Uint8Array(0);
        const br = new BitReader(bytes, 0, bytes.length);
        const NYT = 256;
        const MAX_NODES = 513;

        const parent = new Int32Array(MAX_NODES).fill(-1);
        const left = new Int32Array(MAX_NODES).fill(-1);
        const right = new Int32Array(MAX_NODES).fill(-1);
        const weight = new Uint32Array(MAX_NODES);
        const symbol = new Int32Array(MAX_NODES).fill(-1);
        const symToNode = new Int32Array(257).fill(-1);

        let root = 0;
        let nextNode = 1;
        symbol[root] = NYT;
        symToNode[NYT] = root;

        function swapNodes(a, b) {
            if (a === b || a === root || b === root) return;
            const pa = parent[a];
            const pb = parent[b];
            if (left[pa] === a) left[pa] = b; else right[pa] = b;
            if (left[pb] === b) left[pb] = a; else right[pb] = a;
            parent[a] = pb;
            parent[b] = pa;
        }

        function updateTree(sym) {
            let node = symToNode[sym];
            if (node === -1) {
                const nyt = symToNode[NYT];
                const newInternal = nextNode++;
                const newLeaf = nextNode++;

                const p = parent[nyt];
                if (p !== -1) {
                    if (left[p] === nyt) left[p] = newInternal;
                    else right[p] = newInternal;
                } else {
                    root = newInternal;
                }

                parent[newInternal] = p;
                left[newInternal] = nyt;
                right[newInternal] = newLeaf;
                symbol[newInternal] = -1;
                weight[newInternal] = 1;

                parent[newLeaf] = newInternal;
                symbol[newLeaf] = sym;
                weight[newLeaf] = 1;
                symToNode[sym] = newLeaf;

                parent[nyt] = newInternal;
                node = parent[newInternal];
            }

            while (node !== -1) {
                const w = weight[node];
                let highest = node;
                for (let i = 0; i < nextNode; i++) {
                    if (i !== root && weight[i] === w && weight[highest] < w) {
                        highest = i;
                    }
                }
                if (highest !== node && parent[node] !== highest) {
                    swapNodes(node, highest);
                }
                weight[node]++;
                node = parent[node];
            }
        }

        const out = new Uint8Array(expectedLen);
        for (let i = 0; i < expectedLen; i++) {
            let curr = root;
            while (left[curr] !== -1 || right[curr] !== -1) {
                const bit = br.readBit();
                curr = bit === 0 ? left[curr] : right[curr];
                if (curr === -1) throw new Error('Corrupt FGK Huffman tree path');
            }
            let sym = symbol[curr];
            if (sym === NYT) {
                sym = br.readBits(8);
            }
            out[i] = sym & 0xFF;
            updateTree(sym);
        }
        return out;
    }

    function decompressSecondarySection(sectionBytes, expectedLen) {
        if (expectedLen === 0) return new Uint8Array(0);
        if (sectionBytes.length === 0) throw new Error('Empty secondary compressed section');

        const compId = sectionBytes[0];
        const payload = sectionBytes.subarray(1);

        if (compId === 0) {
            return payload.subarray(0, expectedLen);
        }

        if (compId === 1) {
            return decodeFgkSection(payload, expectedLen);
        }

        if (compId === 2) {
            if (typeof window !== 'undefined' && window.LZMA && typeof window.LZMA.decompress === 'function') {
                const dec = window.LZMA.decompress(payload);
                const bytes = dec instanceof Uint8Array ? dec : new Uint8Array(dec);
                return bytes.subarray(0, expectedLen);
            }
            throw new Error('XDELTA3 LZMA secondary compression requires window.LZMA decoder');
        }

        throw new Error(`Unsupported VCDIFF secondary compressor ID: ${compId}`);
    }

    function parseCustomCodeTable(tableBytes) {
        if (tableBytes.length < 1 + 256 * 2) {
            throw new Error('Custom VCDIFF code table too short');
        }
        const st = { offset: 0 };
        const nearCount = tableBytes[st.offset++];
        const sameCount = tableBytes[st.offset++];
        const table = new Array(256);

        for (let i = 0; i < 256; i++) {
            const t1 = tableBytes[st.offset++];
            const t2 = tableBytes[st.offset++];
            table[i] = [t1 & 0x03, 0, 0, t2 & 0x03, 0, 0];
        }
        for (let i = 0; i < 256; i++) {
            table[i][1] = tableBytes[st.offset++];
        }
        for (let i = 0; i < 256; i++) {
            table[i][4] = tableBytes[st.offset++];
        }
        for (let i = 0; i < 256; i++) {
            const m1 = tableBytes[st.offset++];
            const m2 = tableBytes[st.offset++];
            table[i][2] = m1;
            table[i][5] = m2;
        }

        return {
            table,
            sNear: nearCount || 4,
            sSame: sameCount || 3,
        };
    }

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

        let codeTable = DEFAULT_VCDIFF_TABLE;
        let sNear = 4;
        let sSame = 3;

        const state = { offset: 5 };

        if ((hdrIndicator & VCD_DECOMPRESS) !== 0) {
            const compInfoLen = decodeVcdiffInt(patchBytes, state);
            if (state.offset + compInfoLen > patchBytes.length) {
                throw new Error('Truncated VCDIFF secondary compressor header');
            }
            state.offset += compInfoLen;
        }

        if ((hdrIndicator & VCD_CODETABLE) !== 0) {
            const codeTableLen = decodeVcdiffInt(patchBytes, state);
            if (state.offset + codeTableLen > patchBytes.length) {
                throw new Error('Truncated VCDIFF custom code table');
            }
            const parsed = parseCustomCodeTable(patchBytes.subarray(state.offset, state.offset + codeTableLen));
            codeTable = parsed.table;
            sNear = parsed.sNear;
            sSame = parsed.sSame;
            state.offset += codeTableLen;
        }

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

            const hasAdler = (winIndicator & VCD_ADLER32) !== 0;
            const windowBodyEnd = hasAdler ? deltaEnd - 4 : deltaEnd;
            if (windowBodyEnd < deltaStart) {
                throw new Error('Invalid VCDIFF delta encoding length with Adler32');
            }

            const targetWindowLen = decodeVcdiffInt(patchBytes, state, windowBodyEnd);
            const deltaIndicator = patchBytes[state.offset++];

            const dataSectionLen = decodeVcdiffInt(patchBytes, state, windowBodyEnd);
            const instSectionLen = decodeVcdiffInt(patchBytes, state, windowBodyEnd);
            const addrSectionLen = decodeVcdiffInt(patchBytes, state, windowBodyEnd);

            let origDataLen = dataSectionLen;
            let origInstLen = instSectionLen;
            let origAddrLen = addrSectionLen;

            if ((deltaIndicator & VCD_DATA_COMPRESS) !== 0) {
                origDataLen = decodeVcdiffInt(patchBytes, state, windowBodyEnd);
            }
            if ((deltaIndicator & VCD_INST_COMPRESS) !== 0) {
                origInstLen = decodeVcdiffInt(patchBytes, state, windowBodyEnd);
            }
            if ((deltaIndicator & VCD_ADDR_COMPRESS) !== 0) {
                origAddrLen = decodeVcdiffInt(patchBytes, state, windowBodyEnd);
            }

            const dataStart = state.offset;
            const instStart = dataStart + dataSectionLen;
            const addrStart = instStart + instSectionLen;
            const addrEnd = addrStart + addrSectionLen;

            if (addrEnd > windowBodyEnd) {
                throw new Error('VCDIFF window section bounds exceed delta length');
            }

            const rawData = patchBytes.subarray(dataStart, instStart);
            const rawInst = patchBytes.subarray(instStart, addrStart);
            const rawAddr = patchBytes.subarray(addrStart, addrEnd);

            const dataBytes = (deltaIndicator & VCD_DATA_COMPRESS) !== 0
                ? decompressSecondarySection(rawData, origDataLen)
                : rawData;
            const instBytes = (deltaIndicator & VCD_INST_COMPRESS) !== 0
                ? decompressSecondarySection(rawInst, origInstLen)
                : rawInst;
            const addrBytes = (deltaIndicator & VCD_ADDR_COMPRESS) !== 0
                ? decompressSecondarySection(rawAddr, origAddrLen)
                : rawAddr;

            let dataPtr = 0;
            const instState = { offset: 0 };
            const addrState = { offset: 0 };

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
                    addr = decodeVcdiffInt(addrBytes, addrState, addrBytes.length);
                } else if (mode === VCD_HERE) {
                    addr = here - decodeVcdiffInt(addrBytes, addrState, addrBytes.length);
                } else if (mode >= 2 && mode < 2 + sNear) {
                    addr = near[mode - 2] + decodeVcdiffInt(addrBytes, addrState, addrBytes.length);
                } else {
                    const m = mode - (2 + sNear);
                    if (addrState.offset >= addrBytes.length) {
                        throw new Error('Unexpected EOF reading VCDIFF SAME address byte');
                    }
                    const b = addrBytes[addrState.offset++];
                    addr = same[m * 256 + b];
                }
                updateCache(addr);
                return addr;
            }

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
                if (opType === 0) return;

                let size = opSize;
                if (size === 0) {
                    size = decodeVcdiffInt(instBytes, instState, instBytes.length);
                }

                if (targetPos + size > targetWindowLen) {
                    throw new Error('VCDIFF instruction writes past target window');
                }

                if (opType === 1) {
                    if (dataPtr + size > dataBytes.length) {
                        throw new Error('VCDIFF ADD reads past data section');
                    }
                    targetWindow.set(dataBytes.subarray(dataPtr, dataPtr + size), targetPos);
                    dataPtr += size;
                    targetPos += size;
                } else if (opType === 2) {
                    if (dataPtr + 1 > dataBytes.length) {
                        throw new Error('VCDIFF RUN reads past data section');
                    }
                    const fillByte = dataBytes[dataPtr++];
                    targetWindow.fill(fillByte, targetPos, targetPos + size);
                    targetPos += size;
                } else if (opType === 3) {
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

            while (instState.offset < instBytes.length) {
                const opcode = instBytes[instState.offset++];
                const entry = codeTable[opcode];
                executeOp(entry[0], entry[1], entry[2]);
                executeOp(entry[3], entry[4], entry[5]);
            }

            if (targetPos !== targetWindowLen) {
                throw new Error(
                    `VCDIFF window size mismatch (decoded ${targetPos}, expected ${targetWindowLen})`
                );
            }

            if (hasAdler) {
                const expectedAdler = readU32BE(patchBytes, windowBodyEnd);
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
            } else if (fmt === 'aps') {
                result = applyAps(romBytes, patchBytes);
            } else if (fmt === 'xdelta') {
                result = applyXdelta(romBytes, patchBytes);
            } else {
                throw new Error('Could not detect patch format (.ips, .bps, .ups, .aps, .xdelta)');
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
