<script setup>
import { computed } from 'vue';
import { formatMoney } from '@/legacy/utils/helpers.js';
import { state } from '@/legacy/core/state.js';
import { getMatchingCampaignForProduct, calculateProductCampaignPrice } from '@/legacy/utils/campaign-calculator.js';

const props = defineProps({
    p: Object,
    isPromo: Boolean,
    isRec: Boolean,
    isTop: Boolean,
    rank: Number
});
const emit = defineEmits(['open', 'open-image']);

function parseConfigArray(raw) {
    if (Array.isArray(raw)) return raw;
    if (typeof raw === 'string' && raw.trim()) {
        try {
            const parsed = JSON.parse(raw);
            return Array.isArray(parsed) ? parsed : [];
        } catch (_) {
            return [];
        }
    }
    return [];
}

const hasVariants = computed(() => {
    const p = props.p;
    if (!p) return false;
    return Boolean(p.has_variants) || parseConfigArray(p.variants_config).length > 0;
});

const hasToppings = computed(() => {
    const p = props.p;
    if (!p) return false;
    return Boolean(p.has_toppings) || parseConfigArray(p.toppings_config).length > 0;
});

const hasOptions = computed(() => hasVariants.value || hasToppings.value);

const hasCustomImage = computed(() => {
    const img = props.p?.img;
    return Boolean(img && String(img).trim() && !String(img).includes('placeholder-dish.svg') && !String(img).includes('noimage.png'));
});

function getProductCampaign(x) {
    return getMatchingCampaignForProduct(x, 'Domicilio', state.activeCampaigns);
}

function baseOriginalPrice(x) {
    const camp = getProductCampaign(x);
    if (camp) {
        const res = calculateProductCampaignPrice(x, camp);
        return res.basePrice;
    }
    return Number(x?.price) || 0;
}

function effectivePrice(x) {
    const camp = getProductCampaign(x);
    if (camp) {
        const res = calculateProductCampaignPrice(x, camp);
        return res.finalPrice;
    }
    return (x?.is_promo && x?.promo_price) ? Number(x.promo_price) : (Number(x?.price) || 0);
}

function hasDiscount(x) {
    if (!x) return false;
    const orig = baseOriginalPrice(x);
    const eff = effectivePrice(x);
    return eff < orig;
}
</script>

<template>
    <div class="display-dish-card group" @click="emit('open')">
        <!-- Columna 1 (15%), Filas 1 y 2: Icono de imagen -->
        <div class="display-card-col-img">
            <button
                type="button"
                class="display-img-icon-btn"
                :class="hasCustomImage ? 'is-active' : 'is-placeholder'"
                title="Ver imagen del plato"
                :aria-label="'Ver imagen de ' + (p.name || 'plato')"
                @click.stop="emit('open-image', p)"
            >
                <i class="fas fa-image"></i>
            </button>
        </div>

        <!-- Columna 2 (55%), Fila 1 (o filas 1 y 2 si no hay variantes/toppings): Nombre del plato -->
        <div class="display-card-col-name" :class="{ 'is-multiline': !hasOptions }">
            <span v-if="isTop && rank" class="display-rank-tag">#{{ rank }}</span>
            <h3 class="display-dish-title" :title="p.name">{{ p.name }}</h3>
        </div>

        <!-- Columna 3 (30%), Fila 1: "Desde" cuando el plato tiene variantes -->
        <div v-if="hasVariants" class="display-card-col-desde">Desde</div>

        <!-- Columna 3 (30%): Fila 1 (sin variantes) o Fila 2 (con variantes) o span 2 (sin opciones) -->
        <div class="display-card-col-price" :class="{ 'is-multiline': !hasOptions, 'is-row-2': hasVariants }">
            <div v-if="hasDiscount(p)" class="promo-price-rotator">
                <span class="promo-price-new">
                    {{ formatMoney(effectivePrice(p)) }}
                </span>
                <span class="promo-price-old">
                    {{ formatMoney(baseOriginalPrice(p)) }}
                </span>
            </div>
            <span v-else class="display-regular-price">
                {{ formatMoney(effectivePrice(p)) }}
            </span>
        </div>

        <!-- Fila 2: Cápsulas de variantes y/o toppings (Columna 2 si tiene variantes, Columnas 2 y 3 si solo tiene toppings) -->
        <div v-if="hasOptions" class="display-card-row-options" :class="{ 'is-col-2-only': hasVariants }">
            <span v-if="hasVariants" class="display-opt-pill is-variant" title="Variantes">
                <i class="fas fa-layer-group"></i> Variantes
            </span>
            <span v-if="hasToppings" class="display-opt-pill is-topping" title="Toppings">
                <i class="fas fa-cookie-bite"></i>
                <span class="display-opt-label">Toppings</span>
            </span>
        </div>
    </div>
</template>

<style scoped>
.display-dish-card {
    display: grid;
    grid-template-columns: 15% 55% 30%;
    grid-template-rows: auto auto;
    align-items: center;
    background-color: #ffffff;
    border: 1px solid #e5e7eb;
    border-radius: 0.875rem;
    padding: 0.5rem 0.65rem;
    box-shadow: 0 1px 2px rgba(0, 0, 0, 0.04);
    cursor: pointer;
    transition: box-shadow 0.2s ease, border-color 0.2s ease, transform 0.15s ease;
    overflow: hidden;
    min-width: 0;
}

.display-dish-card:hover {
    border-color: #d1d5db;
    box-shadow: 0 4px 10px rgba(0, 0, 0, 0.06);
}

.display-dish-card:active {
    transform: scale(0.99);
}

/* Columna 1: spans ambas filas */
.display-card-col-img {
    grid-column: 1;
    grid-row: 1 / span 2;
    display: flex;
    align-items: center;
    justify-content: center;
    min-width: 0;
    padding-right: 0.35rem;
}

.display-img-icon-btn {
    width: 2.35rem;
    height: 2.35rem;
    border-radius: 0.7rem;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    font-size: 0.95rem;
    cursor: pointer;
    border: 1px solid transparent;
    transition: transform 0.18s ease, background-color 0.18s ease, color 0.18s ease, border-color 0.18s ease;
}

.display-img-icon-btn.is-active {
    background-color: #fff7ed;
    color: #ea580c;
    border-color: #fed7aa;
}

.display-img-icon-btn.is-active:hover {
    background-color: #ffedd5;
    transform: scale(1.06);
}

.display-img-icon-btn.is-placeholder {
    background-color: #f3f4f6;
    color: #6b7280;
    border-color: #e5e7eb;
}

.display-img-icon-btn.is-placeholder:hover {
    background-color: #e5e7eb;
    transform: scale(1.06);
}

/* Columna 2, Fila 1: Nombre */
.display-card-col-name {
    grid-column: 2;
    grid-row: 1;
    min-width: 0;
    padding: 0 0.45rem;
    display: flex;
    align-items: center;
    gap: 0.3rem;
}

.display-card-col-name.is-multiline {
    grid-row: 1 / span 2;
    align-items: flex-start;
}

.display-dish-title {
    margin: 0;
    font-size: 0.875rem;
    font-weight: 700;
    color: #1f2937;
    line-height: 1.25;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
    min-width: 0;
}

.display-card-col-name.is-multiline .display-dish-title {
    white-space: normal;
    overflow: visible;
    text-overflow: clip;
    word-break: break-word;
}

.display-rank-tag {
    flex-shrink: 0;
    font-size: 0.625rem;
    font-weight: 800;
    background-color: #f97316;
    color: #ffffff;
    padding: 0.05rem 0.35rem;
    border-radius: 0.375rem;
    line-height: 1.3;
}

/* Columna 3, Fila 1 cuando tiene variantes: etiqueta "Desde" */
.display-card-col-desde {
    grid-column: 3;
    grid-row: 1;
    min-width: 0;
    text-align: right;
    font-size: 0.65rem;
    font-weight: 700;
    text-transform: uppercase;
    letter-spacing: 0.04em;
    color: #9ca3af;
    line-height: 1.2;
}

/* Columna 3: Precio (Fila 1 sin variantes, Fila 2 con variantes) */
.display-card-col-price {
    grid-column: 3;
    grid-row: 1;
    min-width: 0;
    text-align: right;
    display: flex;
    justify-content: flex-end;
    align-items: center;
}

.display-card-col-price.is-row-2 {
    grid-row: 2;
    margin-top: 0.25rem;
}

.display-card-col-price.is-multiline {
    grid-row: 1 / span 2;
}

.display-regular-price {
    font-size: 0.875rem;
    font-weight: 800;
    color: #111827;
    line-height: 1.2;
    white-space: nowrap;
}

.promo-price-rotator {
    position: relative;
    width: 100%;
    height: 1.45rem;
    overflow: hidden;
    display: flex;
    align-items: center;
    justify-content: flex-end;
}

.promo-price-new,
.promo-price-old {
    position: absolute;
    right: 0;
    top: 50%;
    transform: translateY(-50%);
    white-space: nowrap;
    line-height: 1;
}

.promo-price-new {
    font-weight: 900;
    font-size: 0.92rem;
    color: #dc2626;
    background-color: #fef2f2;
    border: 1px solid #fecaca;
    padding: 0.14rem 0.4rem;
    border-radius: 0.45rem;
    animation: promoNewPriceCycle 6s ease-in-out infinite;
}

.promo-price-old {
    font-weight: 600;
    font-size: 0.76rem;
    color: #9ca3af;
    text-decoration: line-through;
    padding-right: 0.15rem;
    animation: promoOldPriceCycle 6s ease-in-out infinite;
}

/* ~72% mostrando el precio promocional resaltado, ~24% mostrando el precio antiguo tachado */
@keyframes promoNewPriceCycle {
    0%, 66% {
        opacity: 1;
        transform: translateY(-50%) scale(1.03);
    }
    72%, 93% {
        opacity: 0;
        transform: translateY(-75%) scale(0.95);
    }
    98%, 100% {
        opacity: 1;
        transform: translateY(-50%) scale(1.03);
    }
}

@keyframes promoOldPriceCycle {
    0%, 68% {
        opacity: 0;
        transform: translateY(-25%) scale(0.95);
    }
    74%, 91% {
        opacity: 1;
        transform: translateY(-50%) scale(1);
    }
    96%, 100% {
        opacity: 0;
        transform: translateY(-75%) scale(0.95);
    }
}

/* Fila 2: Cápsulas de variantes y toppings */
.display-card-row-options {
    grid-column: 2 / span 2;
    grid-row: 2;
    min-width: 0;
    margin-top: 0.28rem;
    padding-left: 0.45rem;
    display: flex;
    align-items: center;
    flex-wrap: nowrap;
    overflow: hidden;
    gap: 0.35rem;
}

.display-card-row-options.is-col-2-only {
    grid-column: 2;
    padding-right: 0.45rem;
}

.display-opt-pill {
    display: inline-flex;
    align-items: center;
    gap: 0.25rem;
    font-size: 0.65rem;
    font-weight: 700;
    padding: 0.12rem 0.48rem;
    border-radius: 9999px;
    border: 1px solid transparent;
    line-height: 1.2;
    white-space: nowrap;
    max-width: 100%;
}

.display-opt-pill i {
    flex-shrink: 0;
}

.display-opt-pill.is-variant {
    background-color: #eef2ff;
    color: #4338ca;
    border-color: #c7d2fe;
    flex-shrink: 0;
}

.display-opt-pill.is-topping {
    background-color: #fffbeb;
    color: #b45309;
    border-color: #fde68a;
    flex: 0 1 auto;
    min-width: 0;
    overflow: hidden;
}

.display-opt-label {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
}
</style>
