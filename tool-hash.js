document.addEventListener('DOMContentLoaded', () => {
    const hashInput = document.getElementById('hash-input');
    const hashAlgo = document.getElementById('hash-algo');
    const hashOutput = document.getElementById('hash-output');

    async function computeHash() {
        const text = hashInput.value;
        if (!text) {
            hashOutput.textContent = 'Enter text above...';
            return;
        }
        const algo = hashAlgo.value;
        const data = new TextEncoder().encode(text);
        const hashBuffer = await crypto.subtle.digest(algo, data);
        const hashArray = Array.from(new Uint8Array(hashBuffer));
        hashOutput.textContent = hashArray.map((b) => b.toString(16).padStart(2, '0')).join('');
    }

    hashInput.addEventListener('input', computeHash);
    hashAlgo.addEventListener('change', computeHash);

    document.getElementById('btn-hash-copy').addEventListener('click', (e) => {
        navigator.clipboard.writeText(hashOutput.textContent);
        const btn = e.target;
        btn.textContent = 'Copied!';
        setTimeout(() => (btn.textContent = 'Copy'), 1200);
    });
});
