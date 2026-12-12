document.addEventListener('DOMContentLoaded', () => {
    const checkboxes = document.querySelectorAll('.chmod-box');
    const octalEl = document.getElementById('chmod-octal');
    const symbolicEl = document.getElementById('chmod-symbolic');
    const cmdEl = document.getElementById('chmod-cmd');

    function updateChmod() {
        const roles = [0, 0, 0];
        checkboxes.forEach((box) => {
            if (box.checked) {
                const roleIndex = parseInt(box.getAttribute('data-role'), 10);
                const val = parseInt(box.getAttribute('data-val'), 10);
                roles[roleIndex] += val;
            }
        });

        const octalStr = roles.join('');
        const symbolicStr = '-' + roles.map((num) => {
            return (
                ((num & 4) ? 'r' : '-') +
                ((num & 2) ? 'w' : '-') +
                ((num & 1) ? 'x' : '-')
            );
        }).join('');

        octalEl.textContent = `0${octalStr}`;
        symbolicEl.textContent = symbolicStr;
        cmdEl.textContent = `chmod ${octalStr} script.sh`;
    }

    checkboxes.forEach((box) => box.addEventListener('change', updateChmod));

    document.getElementById('btn-chmod-copy').addEventListener('click', (e) => {
        navigator.clipboard.writeText(cmdEl.textContent);
        const btn = e.target;
        btn.textContent = 'Copied!';
        setTimeout(() => (btn.textContent = 'Copy'), 1200);
    });

    updateChmod();
});
