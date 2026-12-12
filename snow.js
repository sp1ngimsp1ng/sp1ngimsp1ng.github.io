document.addEventListener('DOMContentLoaded', () => {
    // 1. Animate Progress Bars Smoothly
    const skillBars = document.querySelectorAll('.skill-bar');
    setTimeout(() => {
        skillBars.forEach(bar => {
            bar.style.width = bar.getAttribute('data-target');
        });
    }, 150);

    // 2. Live Christmas Countdown
    const countdownEl = document.getElementById('xmas-countdown');
    function updateChristmasCountdown() {
        if (!countdownEl) return;
        const now = new Date();
        let xmasYear = now.getFullYear();
        const xmasDate = new Date(xmasYear, 11, 25, 0, 0, 0);

        if (now > xmasDate && now.getDate() !== 25) {
            xmasDate.setFullYear(xmasYear + 1);
        }

        if (now.getMonth() === 11 && now.getDate() === 25) {
            countdownEl.textContent = '🎄 Merry Christmas!';
            return;
        }

        const diff = xmasDate - now;
        const days = Math.floor(diff / (1000 * 60 * 60 * 24));
        const hours = Math.floor((diff / (1000 * 60 * 60)) % 24);
        countdownEl.textContent = `🎅 ${days}d ${hours}h until Christmas`;
    }
    updateChristmasCountdown();
    setInterval(updateChristmasCountdown, 60000);

    // 3. Responsive Snowfall Canvas
    const canvas = document.getElementById('snow-canvas');
    const ctx = canvas.getContext('2d');
    const toggleBtn = document.getElementById('snow-toggle');
    const modeLabel = document.getElementById('snow-mode-label');

    const snowModes = [
        { name: 'Cozy', count: 65, speedMultiplier: 1 },
        { name: 'Blizzard', count: 160, speedMultiplier: 1.9 },
        { name: 'Off', count: 0, speedMultiplier: 0 }
    ];
    let currentModeIndex = 0;
    let flakes = [];

    function resizeCanvas() {
        canvas.width = window.innerWidth;
        canvas.height = window.innerHeight;
    }

    function initFlakes() {
        flakes = [];
        const mode = snowModes[currentModeIndex];
        for (let i = 0; i < mode.count; i++) {
            flakes.push({
                x: Math.random() * canvas.width,
                y: Math.random() * canvas.height,
                r: Math.random() * 2.8 + 1.2,
                speedY: (Math.random() * 0.9 + 0.4) * mode.speedMultiplier,
                speedX: (Math.random() - 0.5) * 0.6,
                opacity: Math.random() * 0.55 + 0.25
            });
        }
    }

    function renderSnow() {
        ctx.clearRect(0, 0, canvas.width, canvas.height);
        const mode = snowModes[currentModeIndex];

        if (mode.count > 0) {
            for (let i = 0; i < flakes.length; i++) {
                const f = flakes[i];
                ctx.beginPath();
                ctx.arc(f.x, f.y, f.r, 0, Math.PI * 2);
                ctx.fillStyle = `rgba(255, 255, 255, ${f.opacity})`;
                ctx.fill();

                f.y += f.speedY;
                f.x += f.speedX + Math.sin(f.y * 0.015) * 0.25;

                if (f.y > canvas.height + 5) {
                    f.y = -5;
                    f.x = Math.random() * canvas.width;
                }
                if (f.x > canvas.width + 5) f.x = -5;
                if (f.x < -5) f.x = canvas.width + 5;
            }
        }
        requestAnimationFrame(renderSnow);
    }

    toggleBtn.addEventListener('click', () => {
        currentModeIndex = (currentModeIndex + 1) % snowModes.length;
        modeLabel.textContent = `Snow: ${snowModes[currentModeIndex].name}`;
        initFlakes();
    });

    window.addEventListener('resize', () => {
        resizeCanvas();
        initFlakes();
    });

    resizeCanvas();
    initFlakes();
    renderSnow();
});
