document.addEventListener('DOMContentLoaded', () => {
    const inputEl = document.getElementById('codec-input');
    const outputEl = document.getElementById('codec-output');
    const cipherSelectEl = document.getElementById('crypto-cipher');
    const passphraseEl = document.getElementById('crypto-passphrase');

    const textEncoder = new TextEncoder();
    const textDecoder = new TextDecoder();

    function bytesToBase64(bytes) {
        const binString = Array.from(bytes, (byte) => String.fromCodePoint(byte)).join('');
        return btoa(binString);
    }

    function base64ToBytes(base64) {
        const binString = atob(base64.trim());
        return Uint8Array.from(binString, (ch) => ch.codePointAt(0));
    }

    function getCipherConfig(cipherValue) {
        switch (cipherValue) {
            case 'AES-128-GCM':
                return { name: 'AES-GCM', length: 128, ivLength: 12 };
            case 'AES-256-CBC':
                return { name: 'AES-CBC', length: 256, ivLength: 16 };
            case 'AES-128-CBC':
                return { name: 'AES-CBC', length: 128, ivLength: 16 };
            case 'AES-256-GCM':
            default:
                return { name: 'AES-GCM', length: 256, ivLength: 12 };
        }
    }

    async function deriveKey(passphrase, salt, config) {
        const keyMaterial = await crypto.subtle.importKey(
            'raw',
            textEncoder.encode(passphrase),
            'PBKDF2',
            false,
            ['deriveKey']
        );

        return crypto.subtle.deriveKey(
            {
                name: 'PBKDF2',
                salt,
                iterations: 100000,
                hash: 'SHA-256',
            },
            keyMaterial,
            {
                name: config.name,
                length: config.length,
            },
            false,
            ['encrypt', 'decrypt']
        );
    }

    document.getElementById('btn-b64-enc').addEventListener('click', () => {
        try {
            const bytes = textEncoder.encode(inputEl.value);
            outputEl.textContent = bytesToBase64(bytes);
        } catch (err) {
            outputEl.textContent = 'Error encoding Base64.';
        }
    });

    document.getElementById('btn-b64-dec').addEventListener('click', () => {
        try {
            const bytes = base64ToBytes(inputEl.value);
            outputEl.textContent = textDecoder.decode(bytes);
        } catch (err) {
            outputEl.textContent = 'Invalid Base64 string.';
        }
    });

    document.getElementById('btn-hex-enc').addEventListener('click', () => {
        const bytes = textEncoder.encode(inputEl.value);
        outputEl.textContent = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join(' ');
    });

    document.getElementById('btn-hex-dec').addEventListener('click', () => {
        try {
            const cleanHex = inputEl.value.replace(/\s+/g, '');
            if (!cleanHex || cleanHex.length % 2 !== 0 || !/^[0-9a-fA-F]+$/.test(cleanHex)) {
                throw new Error('Invalid hex');
            }
            const bytes = new Uint8Array(cleanHex.match(/.{1,2}/g).map((byte) => parseInt(byte, 16)));
            outputEl.textContent = textDecoder.decode(bytes);
        } catch (err) {
            outputEl.textContent = 'Invalid Hex string.';
        }
    });

    document.getElementById('btn-crypto-enc').addEventListener('click', async () => {
        try {
            if (!window.crypto || !window.crypto.subtle) {
                throw new Error('Web Crypto unavailable (use HTTPS or localhost)');
            }
            const passphrase = passphraseEl.value;
            if (!passphrase) {
                outputEl.textContent = 'Enter a passphrase or key first.';
                return;
            }
            if (!inputEl.value) {
                outputEl.textContent = 'Enter plaintext to encrypt.';
                return;
            }

            const config = getCipherConfig(cipherSelectEl.value);
            const salt = crypto.getRandomValues(new Uint8Array(16));
            const iv = crypto.getRandomValues(new Uint8Array(config.ivLength));
            const key = await deriveKey(passphrase, salt, config);

            const algorithm =
                config.name === 'AES-GCM'
                    ? { name: 'AES-GCM', iv }
                    : { name: 'AES-CBC', iv };

            const cipherBuffer = await crypto.subtle.encrypt(
                algorithm,
                key,
                textEncoder.encode(inputEl.value)
            );

            const payload = [
                bytesToBase64(salt),
                bytesToBase64(iv),
                bytesToBase64(new Uint8Array(cipherBuffer)),
            ].join(':');

            outputEl.textContent = payload;
        } catch (err) {
            outputEl.textContent = `Encryption failed: ${err.message || 'Check cipher & context'}.`;
        }
    });

    document.getElementById('btn-crypto-dec').addEventListener('click', async () => {
        try {
            if (!window.crypto || !window.crypto.subtle) {
                throw new Error('Web Crypto unavailable');
            }
            const passphrase = passphraseEl.value;
            if (!passphrase) {
                outputEl.textContent = 'Enter the passphrase used to encrypt.';
                return;
            }

            const parts = inputEl.value.trim().split(':');
            if (parts.length !== 3) {
                throw new Error('Expected salt:iv:ciphertext format');
            }

            const config = getCipherConfig(cipherSelectEl.value);
            const salt = base64ToBytes(parts[0]);
            const iv = base64ToBytes(parts[1]);
            const cipherBytes = base64ToBytes(parts[2]);

            const key = await deriveKey(passphrase, salt, config);
            const algorithm =
                config.name === 'AES-GCM'
                    ? { name: 'AES-GCM', iv }
                    : { name: 'AES-CBC', iv };

            const plainBuffer = await crypto.subtle.decrypt(algorithm, key, cipherBytes);
            outputEl.textContent = textDecoder.decode(plainBuffer);
        } catch (err) {
            outputEl.textContent = 'Decryption failed (wrong passphrase, cipher, or corrupted payload).';
        }
    });

    document.getElementById('btn-codec-copy').addEventListener('click', (e) => {
        navigator.clipboard.writeText(outputEl.textContent);
        const btn = e.target;
        btn.textContent = 'Copied!';
        setTimeout(() => (btn.textContent = 'Copy'), 1200);
    });
});
