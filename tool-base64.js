document.addEventListener('DOMContentLoaded', () => {
    const inputEl = document.getElementById('codec-input');
    const outputEl = document.getElementById('codec-output');

    document.getElementById('btn-b64-enc').addEventListener('click', () => {
        try {
            const bytes = new TextEncoder().encode(inputEl.value);
            const binString = Array.from(bytes, (byte) => String.fromCodePoint(byte)).join('');
            outputEl.textContent = btoa(binString);
        } catch (err) {
            outputEl.textContent = 'Error encoding Base64.';
        }
    });

    document.getElementById('btn-b64-dec').addEventListener('click', () => {
        try {
            const binString = atob(inputEl.value.trim());
            const bytes = Uint8Array.from(binString, (m) => m.codePointAt(0));
            outputEl.textContent = new TextDecoder().decode(bytes);
        } catch (err) {
            outputEl.textContent = 'Invalid Base64 string.';
        }
    });

    document.getElementById('btn-hex-enc').addEventListener('click', () => {
        const bytes = new TextEncoder().encode(inputEl.value);
        outputEl.textContent = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join(' ');
    });

    document.getElementById('btn-hex-dec').addEventListener('click', () => {
        try {
            const cleanHex = inputEl.value.replace(/\s+/g, '');
            if (!cleanHex || cleanHex.length % 2 !== 0 || !/^[0-9a-fA-F]+$/.test(cleanHex)) {
                throw new Error('Invalid hex');
            }
            const bytes = new Uint8Array(cleanHex.match(/.{1,2}/g).map((byte) => parseInt(byte, 16)));
            outputEl.textContent = new TextDecoder().decode(bytes);
        } catch (err) {
            outputEl.textContent = 'Invalid Hex string.';
        }
    });

    document.getElementById('btn-codec-copy').addEventListener('click', (e) => {
        navigator.clipboard.writeText(outputEl.textContent);
        const btn = e.target;
        btn.textContent = 'Copied!';
        setTimeout(() => (btn.textContent = 'Copy'), 1200);
    });
});
