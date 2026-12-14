(() => {
    const baseRomPicker = document.getElementById('patch-rom-input');
    const patchFilePicker = document.getElementById('patch-file-input');
    const modeSelector = document.getElementById('patch-format');
    const runPatchButton = document.getElementById('btn-patch-apply');
    const feedbackBox = document.getElementById('patch-status');
    const summaryLine = document.getElementById('patch-meta');

    if (!baseRomPicker || !patchFilePicker || !modeSelector || !runPatchButton || !feedbackBox || !summaryLine) {
        return;
    }

    const polyLookup = (() => {
        const lut = new Uint32Array(256);
        for (let idx = 0; idx < 256; idx++) {
            let acc = idx;
            for (let bit = 0; bit < 8; bit++) {
                acc = (acc & 1) ? (0xEDB88320 ^ (acc >>> 1)) : (acc >>> 1);
            }
            lut[idx] = acc >>> 0;
        }
        return lut;
    })();

    function hashCrc32(buf, start = 0, end = buf.length) {
        let state = 0xFFFFFFFF;
        for (let i = start; i < end; i++) {
            state = polyLookup[(state ^ buf[i]) & 0xFF] ^ (state >>> 8);
        }
        return (state ^ 0xFFFFFFFF) >>> 0;
    }

    function checksumAdler(buf, start = 0, len = buf.length) {
        let s1 = 1;
        let s2 = 0;
        const limit = Math.min(buf.length, start + len);
        for (let i = start; i < limit; i++) {
            s1 = (s1 + buf[i]) % 65521;
            s2 = (s2 + s1) % 65521;
        }
        return ((s2 << 16) | s1) >>> 0;
    }

    function u32Little(buf, pos) {
        if (pos + 4 > buf.length) throw new Error('Unexpected end of stream (u32 LE)');
        return (
            (buf[pos]) |
            (buf[pos + 1] << 8) |
            (buf[pos + 2] << 16) |
            (buf[pos + 3] << 24)
        ) >>> 0;
    }

    function u24Big(buf, pos) {
        if (pos + 3 > buf.length) throw new Error('Unexpected end of stream (u24 BE)');
        return ((buf[pos] << 16) | (buf[pos + 1] << 8) | buf[pos + 2]) >>> 0;
    }

    function u16Big(buf, pos) {
        if (pos + 2 > buf.length) throw new Error('Unexpected end of stream (u16 BE)');
        return ((buf[pos] << 8) | buf[pos + 1]) >>> 0;
    }

    function readVarInt(buf, cursor) {
        let total = 0;
        let step = 1;
        while (true) {
            if (cursor.offset >= buf.length) {
                throw new Error('Unexpected end of stream (varint)');
            }
            const raw = buf[cursor.offset++];
            total += (raw & 0x7F) * step;
            if ((raw & 0x80) !== 0) break;
            step <<= 7;
            total += step;
        }
        return total;
    }

    function BinarySlice(input) {
        this._u8array = typeof input === 'number' ? new Uint8Array(input) : new Uint8Array(input);
        this.fileSize = this._u8array.length;
        this.offset = 0;
    }

    BinarySlice.prototype.seek = function (targetPos) {
        this.offset = targetPos;
    };

    BinarySlice.prototype.skip = function (delta) {
        this.offset += delta;
    };

    BinarySlice.prototype.isEOF = function () {
        return this.offset >= this.fileSize;
    };

    BinarySlice.prototype.readU8 = function () {
        if (this.offset >= this.fileSize) {
            throw new Error('Unexpected end of stream (u8)');
        }
        return this._u8array[this.offset++];
    };

    BinarySlice.prototype.readU32 = function () {
        if (this.offset + 4 > this.fileSize) {
            throw new Error('Unexpected end of stream (u32)');
        }
        const word = (
            (this._u8array[this.offset] << 24) |
            (this._u8array[this.offset + 1] << 16) |
            (this._u8array[this.offset + 2] << 8) |
            this._u8array[this.offset + 3]
        ) >>> 0;
        this.offset += 4;
        return word;
    };

    const HDR_SEC = 0x01;
    const HDR_TBL = 0x02;
    const HDR_APP = 0x04;

    const WIN_SRC = 0x01;
    const WIN_TGT = 0x02;
    const WIN_CHK = 0x04;

    const SEC_DATA = 0x01;
    const SEC_INST = 0x02;
    const SEC_ADDR = 0x04;

    const OP_NONE = 0;
    const OP_PUT  = 1;
    const OP_FILL = 2;
    const OP_DUP  = 3;

    const baseOpTable = (() => {
        const list = [];
        const nop = { type: OP_NONE, size: 0, mode: 0 };

        list.push([{ type: OP_FILL, size: 0, mode: 0 }, nop]);

        for (let sz = 0; sz < 18; sz++) {
            list.push([{ type: OP_PUT, size: sz, mode: 0 }, nop]);
        }

        for (let m = 0; m < 9; m++) {
            list.push([{ type: OP_DUP, size: 0, mode: m }, nop]);
            for (let sz = 4; sz < 19; sz++) {
                list.push([{ type: OP_DUP, size: sz, mode: m }, nop]);
            }
        }

        for (let m = 0; m < 6; m++) {
            for (let pSz = 1; pSz < 5; pSz++) {
                for (let dSz = 4; dSz < 7; dSz++) {
                    list.push([
                        { type: OP_PUT, size: pSz, mode: 0 },
                        { type: OP_DUP, size: dSz, mode: m },
                    ]);
                }
            }
        }

        for (let m = 6; m < 9; m++) {
            for (let pSz = 1; pSz < 5; pSz++) {
                list.push([
                    { type: OP_PUT, size: pSz, mode: 0 },
                    { type: OP_DUP, size: 4, mode: m },
                ]);
            }
        }

        for (let m = 0; m < 9; m++) {
            list.push([
                { type: OP_DUP, size: 4, mode: m },
                { type: OP_PUT, size: 1, mode: 0 },
            ]);
        }

        return list;
    })();

    const ADDR_ORIGIN = 0;
    const ADDR_CURSOR = 1;

    function OffsetMemory(nearSlots, sameSlots) {
        this.nearSlots = nearSlots;
        this.sameSlots = sameSlots;
        this.nearBank = new Array(nearSlots);
        this.sameBank = new Array(sameSlots * 256);
    }

    OffsetMemory.prototype.reset = function (addrReader) {
        this.nearCursor = 0;
        this.nearBank.fill(0);
        this.sameBank.fill(0);
        this.addrReader = addrReader;
    };

    OffsetMemory.prototype.resolve = function (curPos, mode) {
        let ptr = 0;
        if (mode === ADDR_ORIGIN) {
            ptr = this.addrReader.read7Bit();
        } else if (mode === ADDR_CURSOR) {
            ptr = curPos - this.addrReader.read7Bit();
        } else if (mode - 2 < this.nearSlots) {
            ptr = this.nearBank[mode - 2] + this.addrReader.read7Bit();
        } else {
            const bank = mode - (2 + this.nearSlots);
            ptr = this.sameBank[bank * 256 + this.addrReader.readU8()];
        }
        this.record(ptr);
        return ptr;
    };

    OffsetMemory.prototype.record = function (ptr) {
        if (this.nearSlots > 0) {
            this.nearBank[this.nearCursor] = ptr;
            this.nearCursor = (this.nearCursor + 1) % this.nearSlots;
        }
        if (this.sameSlots > 0) {
            this.sameBank[ptr % (this.sameSlots * 256)] = ptr;
        }
    };

    const pullBits = function (bitStream, count) {
        let acc = 0;
        let mask = 1 << count;
        while (true) {
            if (bitStream.curMask === 0x100) {
                if (bitStream.pos >= bitStream.end) {
                    throw new Error('Truncated secondary stream');
                }
                bitStream.curByte = bitStream.input[bitStream.pos++];
                bitStream.curMask = 1;
            }
            mask >>= 1;
            if (bitStream.curByte & bitStream.curMask) {
                acc |= mask;
            }
            bitStream.curMask <<= 1;
            if (mask === 1) {
                return acc;
            }
        }
    };

    const huffmanCodec = (function () {
        const SYM_MAX = 256;
        const LEN_CAP = 20;
        const CODE_TOTAL = 22;
        const RUN_SINGLE = 1;
        const EXTRA_BASE = 7;
        const EXTRA_WIDTH = 4;
        const CL_WIDTH = 4;
        const CL_CAP = 15;
        const GRP_WIDTH = 3;
        const SEC_SCALE = 5;
        const SEC_WIDTH = 5;
        const GB_WIDTH = 3;
        const GB_CAP = 7;
        const INIT_ORDER = [0, 4, 5, 6, 7, 8, 9, 10, 3, 11, 2, 12, 13, 1, 14, 15, 16, 17, 18, 19, 20];

        const makeTree = function (lengths, alphabetLen, maxDepth) {
            const counts = new Array(maxDepth + 1).fill(0);
            for (let i = 0; i < alphabetLen; i++) {
                if (lengths[i] > maxDepth) throw new Error('Invalid code length');
                counts[lengths[i]]++;
            }

            let minDepth = 1;
            while (minDepth <= maxDepth && !counts[minDepth]) minDepth++;
            let maxDepthFound = maxDepth;
            while (maxDepthFound > 0 && !counts[maxDepthFound]) maxDepthFound--;
            if (minDepth > maxDepthFound) throw new Error('Empty code table');

            const startIdx = new Array(maxDepth + 2).fill(0);
            const baseVal = new Array(maxDepth + 2).fill(0);
            const maxVal = new Array(maxDepth + 2).fill(0);
            maxVal[minDepth] = counts[minDepth] - 1;
            for (let d = minDepth + 1; d <= maxDepthFound; d++) {
                const prevTop = (maxVal[d - 1] + 1) << 1;
                startIdx[d] = startIdx[d - 1] + counts[d - 1];
                maxVal[d] = prevTop + counts[d] - 1;
                baseVal[d] = prevTop - startIdx[d];
            }

            const symbols = new Uint8Array(alphabetLen);
            for (let i = 0; i < alphabetLen; i++) {
                if (lengths[i] !== 0) {
                    symbols[startIdx[lengths[i]]++] = i;
                }
            }

            return { symbols, baseVal, maxVal, minDepth, maxDepth: maxDepthFound };
        };

        const readSymbol = function (bitStream, tree, limitSym) {
            let code = 0;
            let depth = 0;
            while (true) {
                if (depth === tree.maxDepth) throw new Error('Symbol out of tree');
                if (bitStream.curMask === 0x100) {
                    if (bitStream.pos >= bitStream.end) throw new Error('End of secondary stream');
                    bitStream.curByte = bitStream.input[bitStream.pos++];
                    bitStream.curMask = 1;
                }
                depth++;
                code <<= 1;
                if (bitStream.curByte & bitStream.curMask) code |= 1;
                bitStream.curMask <<= 1;
                if (depth >= tree.minDepth && code <= tree.maxVal[depth]) break;
            }
            if (tree.baseVal[depth] <= code) {
                const pos = code - tree.baseVal[depth];
                if (pos <= limitSym && pos < tree.symbols.length) {
                    return tree.symbols[pos];
                }
            }
            throw new Error('Invalid decoded symbol');
        };

        const expandMtfRuns = function (bitStream, tree, mtfList, targetLen, stride, dest) {
            let idx = 0;
            let repeat = 0;
            let slot = 0;
            let shift = 0;

            while (idx < targetLen) {
                if (stride !== 0 && idx >= stride && dest[idx - stride] === 0) {
                    dest[idx++] = 0;
                    continue;
                }
                if (repeat !== 0) {
                    dest[idx++] = mtfList[0];
                    repeat--;
                    continue;
                }
                if (slot !== 0) {
                    const picked = mtfList[slot];
                    for (let k = slot; k !== 0; k--) {
                        mtfList[k] = mtfList[k - 1];
                    }
                    mtfList[0] = picked;
                    dest[idx++] = picked;
                    slot = 0;
                    continue;
                }
                slot = readSymbol(bitStream, tree, CODE_TOTAL);
                if (slot <= RUN_SINGLE) {
                    repeat = (slot + 1) << shift;
                    slot = 0;
                    shift++;
                } else {
                    slot--;
                    shift = 0;
                }
            }

            if (repeat !== 0) throw new Error('Unconsumed residual repeat');
        };

        const blockDecoder = {
            decodeSection: function (rawArr, startOff, secLen) {
                const bitStream = {
                    input: rawArr,
                    pos: startOff,
                    end: startOff + secLen,
                    curByte: 0,
                    curMask: 0x100,
                };

                let outSize = 0;
                let byteVal;
                do {
                    if (bitStream.pos >= bitStream.end) throw new Error('Missing uncompressed size');
                    byteVal = rawArr[bitStream.pos++];
                    outSize = (outSize * 128) + (byteVal & 0x7f);
                } while (byteVal & 0x80);
                if (outSize === 0) throw new Error('Zero uncompressed size');

                const decoded = new Uint8Array(outSize);
                const groupCount = pullBits(bitStream, GRP_WIDTH) + 1;
                let sectorLen = outSize;
                if (groupCount > 1) {
                    sectorLen = (pullBits(bitStream, SEC_WIDTH) + 1) * SEC_SCALE;
                }
                const sectorCount = 1 + Math.floor((outSize - 1) / sectorLen);

                const codeCount = pullBits(bitStream, EXTRA_WIDTH) + EXTRA_BASE;
                const metaLens = new Uint8Array(CODE_TOTAL);
                for (let i = 0; i < codeCount; i++) {
                    metaLens[i] = pullBits(bitStream, CL_WIDTH);
                }
                const metaTree = makeTree(metaLens, CODE_TOTAL, CL_CAP);
                const mtfState = Uint8Array.from(INIT_ORDER);

                const allLens = new Uint8Array(SYM_MAX * groupCount);
                expandMtfRuns(bitStream, metaTree, mtfState, allLens.length, SYM_MAX, allLens);

                const groupTrees = [];
                for (let g = 0; g < groupCount; g++) {
                    groupTrees.push(makeTree(allLens.subarray(g * SYM_MAX, (g + 1) * SYM_MAX), SYM_MAX, LEN_CAP));
                }

                let sectorMap = null;
                if (groupCount > 1) {
                    const selLens = new Uint8Array(groupCount + 1);
                    const selMtf = new Uint8Array(groupCount + 2);
                    for (let i = 0; i < groupCount + 1; i++) {
                        selLens[i] = pullBits(bitStream, GB_WIDTH);
                        selMtf[i] = i;
                    }
                    const selTree = makeTree(selLens, groupCount + 1, GB_CAP);
                    sectorMap = new Uint8Array(sectorCount);
                    expandMtfRuns(bitStream, selTree, selMtf, sectorCount, 0, sectorMap);
                }

                let writePtr = 0;
                for (let s = 0; s < sectorCount; s++) {
                    let activeTree = groupTrees[0];
                    if (groupCount > 1) {
                        if (sectorMap[s] >= groupCount) throw new Error('Sector group out of range');
                        activeTree = groupTrees[sectorMap[s]];
                    }
                    let rem = Math.min(sectorLen, outSize - writePtr);
                    while (rem--) {
                        decoded[writePtr++] = readSymbol(bitStream, activeTree, SYM_MAX);
                    }
                }

                if (bitStream.pos !== bitStream.end) {
                    throw new Error('Trailing bytes in secondary section');
                }

                return decoded;
            },
        };

        return {
            id: 0x01,
            label: 'Huffman multi-table',
            createSectionDecoders: function () {
                return { data: blockDecoder, inst: blockDecoder, addr: blockDecoder };
            },
        };
    }());

    const lzmaCodec = (function () {
        const XZ_HDR = [0xfd, 0x37, 0x7a, 0x58, 0x5a, 0x00];
        const XZ_HDR_LEN = 12;
        const STATES = 12;
        const POS_CAP = 16;
        const POS_END_IDX = 14;
        const FULL_DISTS = 128;
        const MIN_MATCH = 2;

        const L_C1 = 0;
        const L_C2 = 1;
        const L_LOW = 2;
        const L_MID = L_LOW + POS_CAP * 8;
        const L_HIGH = L_MID + POS_CAP * 8;
        const L_TOTAL = L_HIGH + 256;

        function RangeStream() {
            this.seenHeader = false;
            this.ring = new Uint8Array(0x10000);
            this.ringUsed = 0;
            this.winOrigin = 0;
            this.applyConfig(0x5d);
            this.clearProbs();
        }

        RangeStream.prototype.applyConfig = function (cfgByte) {
            const lc = cfgByte % 9;
            const rem = Math.floor(cfgByte / 9);
            const lp = rem % 5;
            const pb = Math.floor(rem / 5);
            if (pb > 4 || lc + lp > 4) throw new Error('Invalid LZMA parameters');
            this.lc = lc;
            this.lp = lp;
            this.pb = pb;
            this.litTable = new Uint16Array(0x300 << (lc + lp));
        };

        RangeStream.prototype.clearProbs = function () {
            this.st = 0;
            this.d0 = this.d1 = this.d2 = this.d3 = 0;
            const alloc = (n) => new Uint16Array(n).fill(1024);
            this.litTable.fill(1024);
            this.pMatch = alloc(STATES * POS_CAP);
            this.pRep = alloc(STATES);
            this.pG0 = alloc(STATES);
            this.pG1 = alloc(STATES);
            this.pG2 = alloc(STATES);
            this.pLong0 = alloc(STATES * POS_CAP);
            this.pSlot = alloc(4 * 64);
            this.pSpec = alloc(1 + FULL_DISTS - POS_END_IDX);
            this.pAlign = alloc(16);
            this.pLen = alloc(L_TOTAL);
            this.pRepLen = alloc(L_TOTAL);
        };

        RangeStream.prototype.growRing = function (extra) {
            const need = this.ringUsed + extra;
            if (need > this.ring.length) {
                const next = new Uint8Array(Math.max(need, this.ring.length * 2));
                next.set(this.ring.subarray(0, this.ringUsed));
                this.ring = next;
            }
        };

        RangeStream.prototype.startCoder = function (src, at) {
            if (src[at] !== 0) throw new Error('Invalid LZMA range coder header');
            this.src = src;
            this.span = 0xffffffff;
            this.marker = (
                (src[at + 1] << 24) |
                (src[at + 2] << 16) |
                (src[at + 3] << 8) |
                src[at + 4]
            ) >>> 0;
            this.cursor = at + 5;
        };

        RangeStream.prototype.shiftCoder = function () {
            if (this.span < 0x1000000) {
                this.span = (this.span << 8) >>> 0;
                this.marker = ((this.marker << 8) | this.src[this.cursor++]) >>> 0;
            }
        };

        RangeStream.prototype.nextBit = function (table, slot) {
            this.shiftCoder();
            const prob = table[slot];
            const split = (this.span >>> 11) * prob;
            if (this.marker < split) {
                this.span = split;
                table[slot] = prob + ((2048 - prob) >> 5);
                return 0;
            }
            this.span -= split;
            this.marker -= split;
            table[slot] = prob - (prob >> 5);
            return 1;
        };

        RangeStream.prototype.rawBits = function (bits) {
            let out = 0;
            while (bits--) {
                this.shiftCoder();
                this.span = this.span >>> 1;
                if (this.marker >= this.span) {
                    this.marker -= this.span;
                    out = out * 2 + 1;
                } else {
                    out = out * 2;
                }
            }
            return out;
        };

        RangeStream.prototype.treeVal = function (table, base, bits) {
            let node = 1;
            for (let i = 0; i < bits; i++) {
                node = (node << 1) + this.nextBit(table, base + node);
            }
            return node - (1 << bits);
        };

        RangeStream.prototype.revTreeVal = function (table, base, bits) {
            let node = 1;
            let sym = 0;
            for (let i = 0; i < bits; i++) {
                const b = this.nextBit(table, base + node);
                node = (node << 1) + b;
                sym |= b << i;
            }
            return sym;
        };

        RangeStream.prototype.readLen = function (table, pState) {
            if (this.nextBit(table, L_C1) === 0) return this.treeVal(table, L_LOW + pState * 8, 3);
            if (this.nextBit(table, L_C2) === 0) return 8 + this.treeVal(table, L_MID + pState * 8, 3);
            return 16 + this.treeVal(table, L_HIGH, 8);
        };

        RangeStream.prototype.readDist = function (len) {
            const ctx = len < 4 ? len : 3;
            const slot = this.treeVal(this.pSlot, ctx * 64, 6);
            if (slot < 4) return slot;
            const extraBits = (slot >> 1) - 1;
            let dist = (2 | (slot & 1)) * Math.pow(2, extraBits);
            if (slot < POS_END_IDX) {
                dist += this.revTreeVal(this.pSpec, dist - slot, extraBits);
            } else {
                dist += this.rawBits(extraBits - 4) * 16;
                dist += this.revTreeVal(this.pAlign, 0, 4);
            }
            return dist;
        };

        RangeStream.prototype.unpackBlock = function (src, at, rawLen) {
            this.startCoder(src, at);
            const buf = this.ring;
            let wPos = this.ringUsed;
            const endPos = wPos + rawLen;
            const origin = this.winOrigin;
            const pbMask = (1 << this.pb) - 1;
            const lpMask = (1 << this.lp) - 1;
            const lc = this.lc;
            let st = this.st;
            let d0 = this.d0;
            let d1 = this.d1;
            let d2 = this.d2;
            let d3 = this.d3;

            while (wPos < endPos) {
                const relPos = wPos - origin;
                const pState = relPos & pbMask;

                if (this.nextBit(this.pMatch, (st << 4) + pState) === 0) {
                    const prev = relPos > 0 ? buf[wPos - 1] : 0;
                    const litIdx = 0x300 * (((relPos & lpMask) << lc) + (prev >> (8 - lc)));
                    let val = 1;
                    if (st >= 7) {
                        let refByte = buf[wPos - d0 - 1];
                        do {
                            const refBit = (refByte >> 7) & 1;
                            refByte <<= 1;
                            const bit = this.nextBit(this.litTable, litIdx + ((1 + refBit) << 8) + val);
                            val = (val << 1) | bit;
                            if (refBit !== bit) break;
                        } while (val < 0x100);
                    }
                    while (val < 0x100) {
                        val = (val << 1) | this.nextBit(this.litTable, litIdx + val);
                    }
                    buf[wPos++] = val & 0xff;
                    st = st < 4 ? 0 : (st < 10 ? st - 3 : st - 6);
                    continue;
                }

                let matchLen;
                if (this.nextBit(this.pRep, st) === 0) {
                    d3 = d2;
                    d2 = d1;
                    d1 = d0;
                    matchLen = this.readLen(this.pLen, pState);
                    st = st < 7 ? 7 : 10;
                    d0 = this.readDist(matchLen);
                } else {
                    if (relPos === 0) throw new Error('Invalid LZMA stream at start');
                    if (this.nextBit(this.pG0, st) === 0) {
                        if (this.nextBit(this.pLong0, (st << 4) + pState) === 0) {
                            if (d0 >= relPos) throw new Error('LZMA distance out of window');
                            buf[wPos] = buf[wPos - d0 - 1];
                            wPos++;
                            st = st < 7 ? 9 : 11;
                            continue;
                        }
                    } else {
                        let pick;
                        if (this.nextBit(this.pG1, st) === 0) {
                            pick = d1;
                        } else {
                            if (this.nextBit(this.pG2, st) === 0) {
                                pick = d2;
                            } else {
                                pick = d3;
                                d3 = d2;
                            }
                            d2 = d1;
                        }
                        d1 = d0;
                        d0 = pick;
                    }
                    matchLen = this.readLen(this.pRepLen, pState);
                    st = st < 7 ? 8 : 11;
                }

                matchLen += MIN_MATCH;
                if (d0 >= relPos || wPos + matchLen > endPos) {
                    throw new Error('LZMA copy out of bounds');
                }
                for (let k = 0; k < matchLen; k++, wPos++) {
                    buf[wPos] = buf[wPos - d0 - 1];
                }
            }

            this.st = st;
            this.d0 = d0;
            this.d1 = d1;
            this.d2 = d2;
            this.d3 = d3;
            this.ringUsed = wPos;
        };

        RangeStream.prototype.decodeSection = function (rawArr, startOff, secLen) {
            let p = startOff;
            const limit = startOff + secLen;

            let expected = 0;
            let b;
            do {
                if (p >= limit) throw new Error('Truncated LZMA size');
                b = rawArr[p++];
                expected = (expected * 128) + (b & 0x7f);
            } while (b & 0x80);
            if (expected === 0) throw new Error('Zero LZMA size');

            if (!this.seenHeader) {
                for (let i = 0; i < XZ_HDR.length; i++) {
                    if (rawArr[p + i] !== XZ_HDR[i]) throw new Error('Missing XZ header');
                }
                p += XZ_HDR_LEN;
                p += (rawArr[p] + 1) * 4;
                this.seenHeader = true;
            }

            this.growRing(expected);
            const fromIdx = this.ringUsed;
            const toIdx = fromIdx + expected;

            while (this.ringUsed < toIdx) {
                if (p >= limit) throw new Error('Incomplete LZMA2 data');
                const ctrl = rawArr[p++];
                if (ctrl === 0 || (ctrl > 2 && ctrl < 0x80)) {
                    throw new Error('Unsupported LZMA2 block');
                }

                if (ctrl < 0x80) {
                    if (ctrl === 1) this.winOrigin = this.ringUsed;
                    const chunkLen = ((rawArr[p] << 8) | rawArr[p + 1]) + 1;
                    p += 2;
                    if (this.ringUsed + chunkLen > toIdx || p + chunkLen > limit) {
                        throw new Error('Invalid raw LZMA2 chunk');
                    }
                    this.ring.set(rawArr.subarray(p, p + chunkLen), this.ringUsed);
                    this.ringUsed += chunkLen;
                    p += chunkLen;
                } else {
                    const plainLen = (((ctrl & 0x1f) << 16) | (rawArr[p] << 8) | rawArr[p + 1]) + 1;
                    const packLen = ((rawArr[p + 2] << 8) | rawArr[p + 3]) + 1;
                    p += 4;
                    const modeBits = (ctrl >> 5) & 3;
                    if (modeBits === 3) this.winOrigin = this.ringUsed;
                    if (modeBits >= 2) this.applyConfig(rawArr[p++]);
                    if (modeBits >= 1) this.clearProbs();

                    if (this.ringUsed + plainLen > toIdx || p + packLen > limit) {
                        throw new Error('Invalid compressed LZMA2 chunk');
                    }
                    this.unpackBlock(rawArr, p, plainLen);
                    p += packLen;
                }
            }

            return this.ring.slice(fromIdx, toIdx);
        };

        return {
            id: 0x02,
            label: 'LZMA',
            createSectionDecoders: function () {
                return { data: new RangeStream(), inst: new RangeStream(), addr: new RangeStream() };
            },
        };
    }());

    const codecsList = [huffmanCodec, lzmaCodec];

    function DeltaReader(slice, startAt) {
        this.fileSize = slice.fileSize;
        this._u8array = slice._u8array;
        this.offset = startAt || 0;
        this.readU8 = slice.readU8;
        this.readU32 = slice.readU32;
        this.skip = slice.skip;
        this.isEOF = slice.isEOF;
        this.seek = slice.seek;
    }

    DeltaReader.prototype.read7Bit = function () {
        let acc = 0;
        let cur = 0;
        do {
            cur = this.readU8();
            acc = (acc << 7) + (cur & 0x7f);
        } while (cur & 0x80);
        return acc;
    };

    DeltaReader.prototype.parseWinMeta = function () {
        const meta = {
            indicator: this.readU8(),
            sourceLength: 0,
            sourcePosition: 0,
            adler32: false,
        };

        if (meta.indicator & (WIN_SRC | WIN_TGT)) {
            meta.sourceLength = this.read7Bit();
            meta.sourcePosition = this.read7Bit();
        }

        meta.deltaLength = this.read7Bit();
        meta.targetWindowLength = this.read7Bit();
        meta.deltaIndicator = this.readU8();
        if (meta.deltaIndicator & ~(SEC_DATA | SEC_INST | SEC_ADDR)) {
            throw new Error('Unknown section flag: ' + meta.deltaIndicator);
        }

        meta.addRunDataLength = this.read7Bit();
        meta.instructionsLength = this.read7Bit();
        meta.addressesLength = this.read7Bit();

        if (meta.indicator & WIN_CHK) {
            meta.adler32 = this.readU32();
        }

        return meta;
    };

    DeltaReader.prototype.blitTo = function (destSlice, destPos, count) {
        for (let i = 0; i < count; i++) {
            destSlice._u8array[destPos + i] = this._u8array[this.offset + i];
        }
        this.skip(count);
    };

    function runDeltaWindowPatch(romBytes, patchBytes) {
        console.log('[xdelta/vcdiff] Starting patch process, patch size:', patchBytes.length, 'ROM size:', romBytes.length);

        if (
            patchBytes.length < 4 ||
            patchBytes[0] !== 0xd6 ||
            patchBytes[1] !== 0xc3 ||
            patchBytes[2] !== 0xc4
        ) {
            throw new Error('Invalid XDELTA / VCDIFF signature');
        }

        const patchSlice = new BinarySlice(patchBytes);
        const romSlice = new BinarySlice(romBytes);
        const reader = new DeltaReader(patchSlice);

        reader.seek(4);
        const topFlags = reader.readU8();
        console.log('[xdelta/vcdiff] Header flags:', topFlags);

        let chosenCodec;
        if (topFlags & HDR_SEC) {
            const codecId = reader.readU8();
            chosenCodec = codecsList.find((c) => c.id === codecId);
            console.log('[xdelta/vcdiff] Secondary compressor id:', codecId, chosenCodec ? chosenCodec.label : 'unknown');
            if (!chosenCodec) {
                throw new Error('Unsupported secondary decompressor (id=' + codecId + ')');
            }
        }

        if (topFlags & HDR_TBL) {
            const customLen = reader.read7Bit();
            if (customLen !== 0) {
                throw new Error('Unsupported custom code table');
            }
        }

        if (topFlags & HDR_APP) {
            const appLen = reader.read7Bit();
            reader.skip(appLen);
        }

        const bodyStart = reader.offset;
        let outTotal = 0;
        while (!reader.isEOF()) {
            const wm = reader.parseWinMeta();
            outTotal += wm.targetWindowLength;
            reader.skip(wm.addRunDataLength + wm.addressesLength + wm.instructionsLength);
        }
        console.log('[xdelta/vcdiff] Total target output bytes:', outTotal);

        const outSlice = new BinarySlice(outTotal);
        reader.seek(bodyStart);

        const activeDecoders = chosenCodec ? chosenCodec.createSectionDecoders() : null;
        const addrCache = new OffsetMemory(4, 3);
        let winBase = 0;
        let winIndex = 0;

        while (!reader.isEOF()) {
            const wm = reader.parseWinMeta();
            console.log('[xdelta/vcdiff] Processing window #' + winIndex, 'targetWindowLength:', wm.targetWindowLength);
            if (wm.deltaIndicator !== 0 && !chosenCodec) {
                throw new Error('Compressed section without declared decompressor: ' + wm.deltaIndicator);
            }

            let curSecOff = reader.offset;

            let dataStream;
            if (wm.deltaIndicator & SEC_DATA) {
                const raw = activeDecoders.data.decodeSection(reader._u8array, curSecOff, wm.addRunDataLength);
                dataStream = new DeltaReader(new BinarySlice(raw));
            } else {
                dataStream = new DeltaReader(patchSlice, curSecOff);
            }
            curSecOff += wm.addRunDataLength;

            let instStream;
            if (wm.deltaIndicator & SEC_INST) {
                const raw = activeDecoders.inst.decodeSection(reader._u8array, curSecOff, wm.instructionsLength);
                instStream = new DeltaReader(new BinarySlice(raw));
            } else {
                instStream = new DeltaReader(patchSlice, curSecOff);
            }
            curSecOff += wm.instructionsLength;

            let addrStream;
            if (wm.deltaIndicator & SEC_ADDR) {
                const raw = activeDecoders.addr.decodeSection(reader._u8array, curSecOff, wm.addressesLength);
                addrStream = new DeltaReader(new BinarySlice(raw));
            } else {
                addrStream = new DeltaReader(patchSlice, curSecOff);
            }

            let writtenInWin = 0;
            addrCache.reset(addrStream);

            const instLimit = (wm.deltaIndicator & SEC_INST) ? instStream.fileSize : curSecOff;
            while (instStream.offset < instLimit) {
                const opIdx = instStream.readU8();
                for (let slot = 0; slot < 2; slot++) {
                    const step = baseOpTable[opIdx][slot];
                    let span = step.size;
                    if (span === 0 && step.type !== OP_NONE) {
                        span = instStream.read7Bit();
                    }

                    if (step.type === OP_NONE) {
                        continue;
                    } else if (step.type === OP_PUT) {
                        dataStream.blitTo(outSlice, writtenInWin + winBase, span);
                        writtenInWin += span;
                    } else if (step.type === OP_DUP) {
                        const relAddr = addrCache.resolve(writtenInWin + wm.sourceLength, step.mode);
                        let srcIdx = 0;
                        let originBuf = null;
                        if (relAddr < wm.sourceLength) {
                            srcIdx = wm.sourcePosition + relAddr;
                            if (wm.indicator & WIN_SRC) originBuf = romSlice;
                            else if (wm.indicator & WIN_TGT) originBuf = outSlice;
                        } else {
                            srcIdx = winBase + (relAddr - wm.sourceLength);
                            originBuf = outSlice;
                        }
                        let left = span;
                        while (left--) {
                            outSlice._u8array[winBase + writtenInWin++] = originBuf._u8array[srcIdx++];
                        }
                    } else if (step.type === OP_FILL) {
                        const pattern = dataStream.readU8();
                        const dstStart = winBase + writtenInWin;
                        for (let j = 0; j < span; j++) {
                            outSlice._u8array[dstStart + j] = pattern;
                        }
                        writtenInWin += span;
                    } else {
                        throw new Error('Unknown operation');
                    }
                }
            }

            if (
                wm.adler32 &&
                wm.adler32 !== checksumAdler(outSlice._u8array, winBase, wm.targetWindowLength)
            ) {
                throw new Error('Window Adler32 checksum mismatch');
            }

            reader.skip(wm.addRunDataLength + wm.addressesLength + wm.instructionsLength);
            winBase += wm.targetWindowLength;
            winIndex++;
        }

        const tag = chosenCodec ? ` (${chosenCodec.label})` : '';
        console.log('[xdelta/vcdiff] Patch finished, output size:', outSlice._u8array.length);
        return {
            data: outSlice._u8array,
            summary: `XDELTA${tag} ready (${outSlice._u8array.length} bytes)`,
        };
    }

    function looksLikeAps(raw) {
        if (raw.length < 5) return false;
        const s5 = String.fromCharCode(...raw.slice(0, 5));
        const s4 = String.fromCharCode(...raw.slice(0, 4));
        return s5 === 'APS10' || s4 === 'APS1' || (raw[0] === 0x41 && raw[1] === 0x50 && raw[2] === 0x53);
    }

    function guessPatchType(name, raw) {
        const lower = (name || '').toLowerCase();
        if (lower.endsWith('.ips')) return 'ips';
        if (lower.endsWith('.bps')) return 'bps';
        if (lower.endsWith('.ups')) return 'ups';
        if (lower.endsWith('.aps')) return 'aps';
        if (lower.endsWith('.xdelta') || lower.endsWith('.vcdiff') || lower.endsWith('.xdelta3')) {
            return 'xdelta';
        }

        const sig5 = String.fromCharCode(...raw.slice(0, 5));
        if (sig5 === 'PATCH') return 'ips';
        if (sig5 === 'BPS1\0' || String.fromCharCode(...raw.slice(0, 4)) === 'BPS1') return 'bps';
        if (String.fromCharCode(...raw.slice(0, 4)) === 'UPS1') return 'ups';
        if (looksLikeAps(raw)) return 'aps';
        if (raw.length >= 4 && raw[0] === 0xd6 && raw[1] === 0xc3 && raw[2] === 0xc4) return 'xdelta';
        return 'unknown';
    }

    function runIpsPatch(romBytes, patchBytes) {
        console.log('[ips] Starting IPS patch');
        if (String.fromCharCode(...patchBytes.slice(0, 5)) !== 'PATCH') {
            throw new Error('Invalid IPS header');
        }

        let ptr = 5;
        let targetBuf = new Uint8Array(romBytes);

        function growTarget(minSize) {
            if (minSize <= targetBuf.length) return;
            const expanded = new Uint8Array(minSize);
            expanded.set(targetBuf);
            targetBuf = expanded;
        }

        while (ptr + 3 <= patchBytes.length) {
            const tag = String.fromCharCode(...patchBytes.slice(ptr, ptr + 3));
            if (tag === 'EOF') {
                ptr += 3;
                if (ptr + 3 === patchBytes.length) {
                    const cutSize = u24Big(patchBytes, ptr);
                    targetBuf = targetBuf.slice(0, cutSize);
                }
                console.log('[ips] IPS patch finished, output size:', targetBuf.length);
                return { data: targetBuf, summary: `IPS ready (${targetBuf.length} bytes)` };
            }

            const seekAt = u24Big(patchBytes, ptr);
            ptr += 3;
            const chunkSize = u16Big(patchBytes, ptr);
            ptr += 2;

            if (chunkSize === 0) {
                if (ptr + 2 > patchBytes.length) throw new Error('Truncated IPS RLE block');
                const repeatLen = u16Big(patchBytes, ptr);
                ptr += 2;
                if (ptr + 1 > patchBytes.length) throw new Error('Missing IPS RLE byte');
                const filler = patchBytes[ptr++];
                growTarget(seekAt + repeatLen);
                targetBuf.fill(filler, seekAt, seekAt + repeatLen);
            } else {
                if (ptr + chunkSize > patchBytes.length) throw new Error('Truncated IPS block');
                growTarget(seekAt + chunkSize);
                targetBuf.set(patchBytes.subarray(ptr, ptr + chunkSize), seekAt);
                ptr += chunkSize;
            }
        }

        throw new Error('Missing EOF marker in IPS patch');
    }

    function runApsPatch(romBytes, patchBytes) {
        console.log('[aps] Starting APS patch');
        if (!looksLikeAps(patchBytes)) {
            throw new Error('Invalid APS header');
        }

        let ptr = 5;
        let targetBuf = new Uint8Array(romBytes);
        let chunksDone = 0;

        function growTarget(minSize) {
            if (minSize <= targetBuf.length) return;
            const expanded = new Uint8Array(minSize);
            expanded.set(targetBuf);
            targetBuf = expanded;
        }

        while (ptr + 5 <= patchBytes.length) {
            const rawSeek = u32Little(patchBytes, ptr);
            ptr += 4;
            const kind = patchBytes[ptr++];

            if (rawSeek === 0xFFFFFFFF && kind === 0xFF) break;

            const scaled = (rawSeek & 0x80000000) !== 0;
            const destOffset = scaled ? ((rawSeek & 0x7FFFFFFF) * 0x10000) : rawSeek;

            if (kind === 0x00) {
                if (ptr + 3 > patchBytes.length) throw new Error('Truncated APS RLE block');
                const len = (patchBytes[ptr] | (patchBytes[ptr + 1] << 8)) >>> 0;
                ptr += 2;
                const val = patchBytes[ptr++];
                growTarget(destOffset + len);
                targetBuf.fill(val, destOffset, destOffset + len);
                chunksDone++;
            } else if (kind === 0x01) {
                if (ptr + 2 > patchBytes.length) throw new Error('Truncated APS extended size');
                const len = (patchBytes[ptr] | (patchBytes[ptr + 1] << 8)) >>> 0;
                ptr += 2;
                if (ptr + len > patchBytes.length) throw new Error('Truncated APS extended data');
                growTarget(destOffset + len);
                targetBuf.set(patchBytes.subarray(ptr, ptr + len), destOffset);
                ptr += len;
                chunksDone++;
            } else {
                const len = kind;
                if (ptr + len > patchBytes.length) {
                    throw new Error(`Truncated APS block at 0x${destOffset.toString(16)}`);
                }
                growTarget(destOffset + len);
                targetBuf.set(patchBytes.subarray(ptr, ptr + len), destOffset);
                ptr += len;
                chunksDone++;
            }
        }

        if (chunksDone === 0) throw new Error('No blocks found in APS patch');
        console.log('[aps] APS patch finished, chunks:', chunksDone, 'output size:', targetBuf.length);
        return { data: targetBuf, summary: `APS ready (${chunksDone} blocks, ${targetBuf.length} bytes)` };
    }

    function runBpsPatch(romBytes, patchBytes) {
        console.log('[bps] Starting BPS patch');
        if (patchBytes.length < 12) throw new Error('BPS patch too short');
        if (String.fromCharCode(...patchBytes.slice(0, 4)) !== 'BPS1') {
            throw new Error('Invalid BPS signature');
        }

        const expectedPatchSum = u32Little(patchBytes, patchBytes.length - 4);
        const actualPatchSum = hashCrc32(patchBytes, 0, patchBytes.length - 4);
        if (expectedPatchSum !== actualPatchSum) throw new Error('Invalid BPS patch CRC32');

        const expectedSrcSum = u32Little(patchBytes, patchBytes.length - 12);
        const expectedOutSum = u32Little(patchBytes, patchBytes.length - 8);
        const actualSrcSum = hashCrc32(romBytes);
        if (expectedSrcSum !== actualSrcSum) {
            throw new Error(
                `Source CRC32 mismatch (expected ${expectedSrcSum.toString(16).padStart(8, '0')}, got ${actualSrcSum.toString(16).padStart(8, '0')})`
            );
        }

        const cursor = { offset: 4 };
        const srcLen = readVarInt(patchBytes, cursor);
        const outLen = readVarInt(patchBytes, cursor);
        const metaLen = readVarInt(patchBytes, cursor);
        cursor.offset += metaLen;

        if (srcLen !== romBytes.length) {
            throw new Error(`Incompatible ROM size (${romBytes.length} vs ${srcLen})`);
        }

        const outBuf = new Uint8Array(outLen);
        let outCursor = 0;
        let srcRel = 0;
        let outRel = 0;
        const bodyEnd = patchBytes.length - 12;

        while (cursor.offset < bodyEnd) {
            const cmd = readVarInt(patchBytes, cursor);
            const code = cmd & 3;
            const runLen = (cmd >>> 2) + 1;

            if (code === 0) {
                for (let i = 0; i < runLen; i++) {
                    outBuf[outCursor] = outCursor < romBytes.length ? romBytes[outCursor] : 0;
                    outCursor++;
                }
            } else if (code === 1) {
                if (cursor.offset + runLen > bodyEnd) throw new Error('BPS target read out of bounds');
                outBuf.set(patchBytes.subarray(cursor.offset, cursor.offset + runLen), outCursor);
                cursor.offset += runLen;
                outCursor += runLen;
            } else if (code === 2) {
                const rawDelta = readVarInt(patchBytes, cursor);
                const sign = (rawDelta & 1) ? -1 : 1;
                srcRel += sign * (rawDelta >>> 1);
                if (srcRel < 0 || srcRel + runLen > romBytes.length) throw new Error('BPS source copy out of bounds');
                outBuf.set(romBytes.subarray(srcRel, srcRel + runLen), outCursor);
                outCursor += runLen;
                srcRel += runLen;
            } else if (code === 3) {
                const rawDelta = readVarInt(patchBytes, cursor);
                const sign = (rawDelta & 1) ? -1 : 1;
                outRel += sign * (rawDelta >>> 1);
                if (outRel < 0 || outRel >= outCursor) throw new Error('BPS target copy out of bounds');
                for (let i = 0; i < runLen; i++) {
                    outBuf[outCursor] = outBuf[outRel + i];
                    outCursor++;
                }
                outRel += runLen;
            }
        }

        const actualOutSum = hashCrc32(outBuf);
        if (expectedOutSum !== actualOutSum) throw new Error('Final CRC32 mismatch');

        console.log('[bps] BPS patch verified and finished, output size:', outBuf.length);
        return { data: outBuf, summary: `BPS verified and ready (${outBuf.length} bytes)` };
    }

    function runUpsPatch(romBytes, patchBytes) {
        console.log('[ups] Starting UPS patch');
        if (patchBytes.length < 16) throw new Error('UPS patch too short');
        if (String.fromCharCode(...patchBytes.slice(0, 4)) !== 'UPS1') {
            throw new Error('Invalid UPS signature');
        }

        const expectedPatchSum = u32Little(patchBytes, patchBytes.length - 4);
        const actualPatchSum = hashCrc32(patchBytes, 0, patchBytes.length - 4);
        if (expectedPatchSum !== actualPatchSum) throw new Error('Invalid UPS patch CRC32');

        const expectedSrcSum = u32Little(patchBytes, patchBytes.length - 12);
        const expectedOutSum = u32Little(patchBytes, patchBytes.length - 8);
        const actualSrcSum = hashCrc32(romBytes);
        if (expectedSrcSum !== actualSrcSum) {
            throw new Error(
                `Source CRC32 mismatch (expected ${expectedSrcSum.toString(16).padStart(8, '0')}, got ${actualSrcSum.toString(16).padStart(8, '0')})`
            );
        }

        const cursor = { offset: 4 };
        const srcLen = readVarInt(patchBytes, cursor);
        const outLen = readVarInt(patchBytes, cursor);

        if (srcLen !== romBytes.length) {
            throw new Error(`Incompatible ROM size (${romBytes.length} vs ${srcLen})`);
        }

        const outBuf = new Uint8Array(outLen);
        const common = Math.min(srcLen, outLen);
        for (let i = 0; i < common; i++) {
            outBuf[i] = romBytes[i];
        }

        let pos = 0;
        const limit = patchBytes.length - 12;

        while (cursor.offset < limit) {
            pos += readVarInt(patchBytes, cursor);
            while (cursor.offset < limit) {
                const maskByte = patchBytes[cursor.offset++];
                if (maskByte === 0) {
                    pos++;
                    break;
                }
                if (pos < outBuf.length) outBuf[pos] ^= maskByte;
                pos++;
            }
        }

        const actualOutSum = hashCrc32(outBuf);
        if (expectedOutSum !== actualOutSum) throw new Error('Final CRC32 mismatch');

        console.log('[ups] UPS patch verified and finished, output size:', outBuf.length);
        return { data: outBuf, summary: `UPS verified and ready (${outBuf.length} bytes)` };
    }

    function triggerSave(bytes, fileName) {
        console.log('[download] Triggering Blob download for:', fileName, 'size:', bytes.length);
        const blob = new Blob([bytes], { type: 'application/octet-stream' });
        const href = URL.createObjectURL(blob);
        const link = document.createElement('a');
        link.href = href;
        link.download = fileName;
        document.body.appendChild(link);
        link.click();
        link.remove();
        setTimeout(() => URL.revokeObjectURL(href), 1000);
    }

    function makeResultName(romName, patchName) {
        const romDot = romName.lastIndexOf('.');
        const romExt = romDot > 0 ? romName.slice(romDot) : '.bin';

        const patchDot = patchName.lastIndexOf('.');
        const patchStem = patchDot > 0 ? patchName.slice(0, patchDot) : patchName;

        return `${patchStem}${romExt}`;
    }

    runPatchButton.addEventListener('click', async () => {
        const romItem = baseRomPicker.files && baseRomPicker.files[0];
        const patchItem = patchFilePicker.files && patchFilePicker.files[0];

        if (!romItem || !patchItem) {
            console.warn('[patcher] Missing ROM or patch file');
            feedbackBox.textContent = 'Choisis une ROM de base et un fichier patch.';
            feedbackBox.className = 'p-2.5 rounded-xl bg-black/50 border border-rose-500/40 text-xs font-mono text-rose-300';
            return;
        }

        try {
            console.log('[patcher] Reading files:', romItem.name, 'and', patchItem.name);
            const [romRaw, patchRaw] = await Promise.all([romItem.arrayBuffer(), patchItem.arrayBuffer()]);
            const romBytes = new Uint8Array(romRaw);
            const patchBytes = new Uint8Array(patchRaw);

            let kind = modeSelector.value;
            if (kind === 'auto') {
                kind = guessPatchType(patchItem.name, patchBytes);
            }
            console.log('[patcher] Resolved patch format:', kind);

            let built;
            if (kind === 'ips') built = runIpsPatch(romBytes, patchBytes);
            else if (kind === 'bps') built = runBpsPatch(romBytes, patchBytes);
            else if (kind === 'ups') built = runUpsPatch(romBytes, patchBytes);
            else if (kind === 'aps') built = runApsPatch(romBytes, patchBytes);
            else if (kind === 'xdelta' || kind === 'vcdiff') built = runDeltaWindowPatch(romBytes, patchBytes);
            else throw new Error('Unrecognized format (IPS, BPS, UPS, APS, XDELTA, VCDIFF)');

            const outFileName = makeResultName(romItem.name, patchItem.name);
            triggerSave(built.data, outFileName);

            const digest = hashCrc32(built.data).toString(16).padStart(8, '0');
            console.log('[patcher] Done. Output file:', outFileName, 'CRC32:', digest);
            summaryLine.textContent = `CRC32: ${digest} • Fichier: ${outFileName}`;
            feedbackBox.textContent = `${built.summary} — téléchargement lancé.`;
            feedbackBox.className = 'p-2.5 rounded-xl bg-black/50 border border-emerald-500/40 text-xs font-mono text-emerald-300';
        } catch (err) {
            console.error('[patcher] Patch error:', err);
            feedbackBox.textContent = `Échec : ${err && err.message ? err.message : String(err)}`;
            feedbackBox.className = 'p-2.5 rounded-xl bg-black/50 border border-rose-500/40 text-xs font-mono text-rose-300';
        }
    });
})();
