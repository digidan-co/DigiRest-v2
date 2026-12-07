export const $ = (id) => document.getElementById(id);
export const formatMoney = (num) => '$' + Number(num).toLocaleString('es-CO', { minimumFractionDigits: 0, maximumFractionDigits: 0 });

export const getStatusBadge = (status) => {
    let classes = 'bg-gray-100 text-gray-600'; // Default
    if (status === 'Pendiente') classes = 'bg-white text-gray-600 border border-gray-200';
    if (status === 'Recibido') classes = 'bg-yellow-100 text-yellow-700';
    if (status === 'En preparación') classes = 'bg-orange-100 text-orange-700';
    if (status === 'Terminado') classes = 'bg-green-100 text-green-700';
    if (status === 'En Reparto') classes = 'bg-blue-100 text-blue-700';
    if (status === 'Entregado') classes = 'bg-green-200 text-green-800';
    if (status === 'Cobrado') classes = 'bg-teal-100 text-teal-700';
    if (status === 'Anulado') classes = 'bg-red-100 text-red-700';

    return `<span class="px-2 py-0.5 rounded-full text-[10px] font-bold uppercase ${classes}">${status}</span>`;
};

export const getDateMillis = (date) => {
    if (!date) return 0;
    if (typeof date.toMillis === 'function') return date.toMillis();
    if (date instanceof Date) return date.getTime();
    if (typeof date === 'string') return new Date(date).getTime();
    if (typeof date.seconds === 'number') return date.seconds * 1000;
    return 0;
};

export const getSafeDate = (date) => {
    if (!date) return new Date();
    if (typeof date.toDate === 'function') return date.toDate();
    return new Date(date);
};

export const COLOMBIA_TIMEZONE = 'America/Bogota';

export function parseOrderTimestamp(timestamp) {
    if (!timestamp) return null;
    if (typeof timestamp.toDate === 'function') {
        const d = timestamp.toDate();
        return isNaN(d.getTime()) ? null : d;
    }
    if (typeof timestamp.toMillis === 'function') {
        const d = new Date(timestamp.toMillis());
        return isNaN(d.getTime()) ? null : d;
    }
    if (typeof timestamp.seconds === 'number') {
        const d = new Date(timestamp.seconds * 1000);
        return isNaN(d.getTime()) ? null : d;
    }
    if (timestamp instanceof Date) {
        return isNaN(timestamp.getTime()) ? null : timestamp;
    }
    if (typeof timestamp === 'number') {
        const d = new Date(timestamp);
        return isNaN(d.getTime()) ? null : d;
    }
    if (typeof timestamp === 'string') {
        let normalized = timestamp.trim();
        if (!normalized) return null;
        if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}/.test(normalized)) {
            normalized = normalized.replace(' ', 'T');
        }
        if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?$/.test(normalized)) {
            normalized += 'Z';
        }
        const d = new Date(normalized);
        return isNaN(d.getTime()) ? null : d;
    }
    const d = new Date(timestamp);
    return isNaN(d.getTime()) ? null : d;
}

export function getColombiaDateString(timestamp = new Date()) {
    try {
        const d = timestamp ? parseOrderTimestamp(timestamp) : new Date();
        if (!d || isNaN(d.getTime())) {
            return new Date().toLocaleDateString('en-CA', { timeZone: COLOMBIA_TIMEZONE });
        }
        return d.toLocaleDateString('en-CA', { timeZone: COLOMBIA_TIMEZONE });
    } catch (_) {
        return new Date().toLocaleDateString('en-CA', { timeZone: COLOMBIA_TIMEZONE });
    }
}

export function isSameDayOrder(orderTimestamp) {
    if (!orderTimestamp) return false;
    const parsed = parseOrderTimestamp(orderTimestamp);
    if (!parsed) return false;
    return getColombiaDateString(parsed) === getColombiaDateString(new Date());
}

export function getMsUntilNextColombiaMidnight(now = new Date()) {
    const todayStr = getColombiaDateString(now);
    const endOfToday = new Date(`${todayStr}T23:59:59.999-05:00`);
    const ms = endOfToday.getTime() - now.getTime() + 50;
    return Math.max(1000, Math.min(ms, 24 * 60 * 60 * 1000 + 1000));
}

export function initSlideButtons() {
    document.querySelectorAll('.slider-container').forEach(slider => {
        const thumb = slider.querySelector('.slider-thumb');
        const text = slider.querySelector('.slider-text');
        if (!thumb) return;

        // If already initialized, make sure position is reset and return
        if (slider.dataset.initialized === 'true') {
            thumb.style.transform = 'translateX(0)';
            if (text) text.style.opacity = '1';
            return;
        }
        slider.dataset.initialized = 'true';

        let isDragging = false;
        let startX = 0;
        let currentX = 0;

        const resetSlider = () => {
            thumb.style.transition = 'transform 0.3s cubic-bezier(0.4, 0, 0.2, 1)';
            thumb.style.transform = 'translateX(0)';
            if (text) {
                text.style.transition = 'opacity 0.3s ease';
                text.style.opacity = '1';
            }
            currentX = 0;
            isDragging = false;
        };

        const startDrag = (e) => {
            isDragging = true;
            startX = (e.touches ? e.touches[0].clientX : e.clientX);
            thumb.style.transition = 'none';
            if (text) text.style.transition = 'none';
        };

        const moveDrag = (e) => {
            if (!isDragging) return;
            const clientX = (e.touches ? e.touches[0].clientX : e.clientX);
            const deltaX = clientX - startX;
            const maxDrag = slider.offsetWidth - thumb.offsetWidth - 8;

            currentX = Math.max(0, Math.min(deltaX, maxDrag));
            thumb.style.transform = `translateX(${currentX}px)`;

            if (text && maxDrag > 0) {
                const opacity = 1 - (currentX / maxDrag);
                text.style.opacity = Math.max(0, Math.min(1, opacity));
            }
        };

        const endDrag = () => {
            if (!isDragging) return;
            isDragging = false;

            const maxDrag = slider.offsetWidth - thumb.offsetWidth - 8;
            if (currentX > maxDrag * 0.9) {
                thumb.style.transition = 'transform 0.2s ease';
                thumb.style.transform = `translateX(${maxDrag}px)`;
                if (text) text.style.opacity = '0';

                const id = slider.dataset.id;
                const action = slider.dataset.action;
                const callbackName = slider.dataset.callback;

                if (callbackName === 'updateChefStatus' && window.updateChefStatus) window.updateChefStatus(id, action);
                if (callbackName === 'updateOrderStatus' && window.updateOrderStatus) window.updateOrderStatus(id, action);
                if (callbackName === 'updateWaiterOrderStatus' && window.updateWaiterOrderStatus) window.updateWaiterOrderStatus(id, action);

                // Auto-reset position after triggering callback so the slider never remains stuck
                setTimeout(resetSlider, 250);
            } else {
                resetSlider();
            }
        };

        thumb.addEventListener('mousedown', startDrag);
        thumb.addEventListener('touchstart', startDrag, { passive: true });

        document.addEventListener('mousemove', moveDrag);
        document.addEventListener('touchmove', moveDrag, { passive: true });

        document.addEventListener('mouseup', endDrag);
        document.addEventListener('touchend', endDrag);
    });
}

// XSS Prevention
export const escapeHtml = (unsafe) => {
    if (typeof unsafe !== 'string') return unsafe;
    return unsafe
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;")
        .replace(/'/g, "&#039;");
};
