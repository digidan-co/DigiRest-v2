<script setup>
import { ref, computed, nextTick, watch, onMounted, onUnmounted } from 'vue';
import { state } from '@/legacy/core/state.js';
import { formatMoney } from '@/legacy/utils/helpers.js';
import { getTopDishes7d } from '@/legacy/services/product-service.js';
import { getToppings } from '@/legacy/services/toppings-service.js';
import { getMatchingCampaignForProduct, calculateProductCampaignPrice } from '@/legacy/utils/campaign-calculator.js';
import DisplayCard from '@/components/DisplayCard.vue';
import CategoryIcon from '@/components/CategoryIcon.vue';

const searchTerm = ref('');
const activeCat = ref('Todos');
const visibleCat = ref('Todos');
const stickyBarRef = ref(null);
const chipsRowRef = ref(null);
const imageModalProduct = ref(null);
const detailModalProduct = ref(null);

const restaurantName = computed(() => state.restaurantData.name || 'Restaurante');
const bannerUrl = computed(() => state.config.banner || '');
const isOpen = computed(() => state.restaurantData.isOpen !== false);
const sn = computed(() => state.restaurantData.socialNetworks || {});

const availableProducts = computed(() => (state.products || []).filter(p => p.available !== 0 && p.available !== false));
const hasPromos = computed(() => availableProducts.value.some(p => p.is_promo));
const hasRecommended = computed(() => availableProducts.value.some(p => p.is_recommended));
const hasTopDishes = computed(() => (state.topDishes7d || []).length > 0);

const categoryChips = computed(() => {
    const chips = [{ id: 'Todos', label: 'Todos', icon: '', cls: 'filter-chip-default' }];
    if (hasPromos.value) chips.push({ id: '🔥 Promos', label: 'Promos', icon: 'fa-fire', cls: 'filter-chip-promo' });
    if (hasRecommended.value) chips.push({ id: '⭐ Recomendados', label: 'Recomendados', icon: 'fa-star', cls: 'filter-chip-rec' });
    if (hasTopDishes.value) chips.push({ id: '🏆 Más Pedidos', label: 'Más Pedidos', icon: 'fa-trophy', cls: 'filter-chip-top' });
    (state.categories || []).forEach(c => chips.push({ id: c.name, label: c.name, icon: '', cls: 'filter-chip-default' }));
    return chips;
});

const promoDishes = computed(() => availableProducts.value.filter(p => p.is_promo));
const recDishes = computed(() => availableProducts.value.filter(p => p.is_recommended));
const topDishes = computed(() => (state.topDishes7d || []).filter(p => p.available !== 0 && p.available !== false).slice(0, 8));

const isDefaultAll = computed(() => activeCat.value === 'Todos' && !searchTerm.value.trim());

const regularTitle = computed(() => {
    if (!isDefaultAll.value) {
        const s = searchTerm.value.trim();
        if (s) return `Resultados de búsqueda: "${s}"`;
        if (activeCat.value === '🔥 Promos') return '🔥 Promociones Especiales';
        if (activeCat.value === '⭐ Recomendados') return '⭐ Recomendados de la Casa';
        if (activeCat.value === '🏆 Más Pedidos') return '🏆 Los Más Pedidos de la Semana';
        return activeCat.value;
    }
    return 'Nuestra Carta Completa';
});

const filteredProducts = computed(() => {
    const search = searchTerm.value.toLowerCase().trim();
    let filtered = availableProducts.value.filter(p => {
        let matchesCategory = true;
        if (activeCat.value === 'Todos') matchesCategory = true;
        else if (activeCat.value === '🔥 Promos') matchesCategory = Boolean(p.is_promo);
        else if (activeCat.value === '⭐ Recomendados') matchesCategory = Boolean(p.is_recommended);
        else if (activeCat.value === '🏆 Más Pedidos') matchesCategory = (state.topDishes7d || []).some(t => t.id === p.id);
        else matchesCategory = p.category === activeCat.value;
        const matchesSearch = !search || (p.name || '').toLowerCase().includes(search) || (p.desc && p.desc.toLowerCase().includes(search));
        return matchesCategory && matchesSearch;
    });
    if (activeCat.value === 'Todos') {
        filtered = filtered.sort((a, b) => {
            if (a.category !== b.category) return a.category.localeCompare(b.category, 'es');
            return a.name.localeCompare(b.name, 'es');
        });
    }
    return filtered;
});

const groupedProducts = computed(() => {
    const list = filteredProducts.value;
    if (!list || list.length === 0) return [];

    const map = new Map();
    list.forEach(p => {
        const cat = p.category || 'Otros';
        if (!map.has(cat)) {
            map.set(cat, []);
        }
        map.get(cat).push(p);
    });

    const categoryList = state.categories || [];
    const categoryOrder = categoryList.map(c => c.name);
    const categoryIconMap = new Map(categoryList.map(c => [c.name, c.icon || '']));
    const groups = [];

    categoryOrder.forEach(catName => {
        if (map.has(catName)) {
            groups.push({
                category: catName,
                icon: categoryIconMap.get(catName) || '',
                products: map.get(catName)
            });
            map.delete(catName);
        }
    });

    map.forEach((products, category) => {
        groups.push({ category, icon: categoryIconMap.get(category) || '', products });
    });

    return groups;
});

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

function getDetailPricing(p) {
    if (!p) return { finalPrice: 0, basePrice: 0, hasDiscount: false, badge: null };
    const camp = getMatchingCampaignForProduct(p, 'Domicilio', state.activeCampaigns);
    if (camp) {
        const res = calculateProductCampaignPrice(p, camp);
        return {
            finalPrice: res.finalPrice,
            basePrice: res.basePrice,
            hasDiscount: res.discountAmount > 0,
            badge: camp.discount_percent > 0 ? `Campaña -${camp.discount_percent}%` : 'Campaña'
        };
    }
    const base = Number(p.price) || 0;
    const promo = Number(p.promo_price) || 0;
    const isPromo = Boolean(p.is_promo && promo > 0 && promo < base);
    return {
        finalPrice: isPromo ? promo : base,
        basePrice: base,
        hasDiscount: isPromo,
        badge: isPromo ? 'Promoción' : null
    };
}

const detailPricing = computed(() => getDetailPricing(detailModalProduct.value));

const detailVariants = computed(() => {
    const p = detailModalProduct.value;
    if (!p) return [];
    const list = parseConfigArray(p.variants_config);
    return list.map(v => {
        const regular = Number(v.price) || 0;
        const promo = Number(v.promo_price) || 0;
        const isPromo = Boolean(p.is_promo && promo > 0 && promo < regular);
        return {
            id: v.id || v.name,
            name: v.name,
            isDefault: Boolean(v.is_default),
            regularPrice: regular,
            finalPrice: isPromo ? promo : regular,
            isPromo
        };
    });
});

const detailToppings = computed(() => {
    const p = detailModalProduct.value;
    if (!p) return { mandatory: [], optional: [] };
    const configs = parseConfigArray(p.toppings_config);
    const mandMap = new Map();
    const optMap = new Map();

    configs.forEach((item, idx) => {
        if (!item || typeof item !== 'object' || !item.name) return;
        const id = item.id !== undefined ? String(item.id) : `top_${idx}`;
        const name = String(item.name).trim();
        if (!name) return;
        const groupName = (item.group_name || 'Adiciones').trim();
        const isRequired = item.is_required === true || item.is_required === 1 || item.is_required === '1';

        let extraPrice = Number(item.price) || 0;
        if (extraPrice <= 0 && item.base_price) {
            extraPrice = Number(item.base_price) || 0;
        }
        if (extraPrice <= 0 && Array.isArray(state.toppings) && state.toppings.length > 0) {
            const defT = state.toppings.find(t =>
                String(t.id) === String(id) ||
                String(t.name || '').trim().toLowerCase() === name.toLowerCase()
            );
            if (defT && Number(defT.price) > 0) {
                extraPrice = Number(defT.price);
            }
        }

        const targetMap = isRequired ? mandMap : optMap;
        if (!targetMap.has(groupName)) {
            targetMap.set(groupName, { name: groupName, items: [] });
        }
        targetMap.get(groupName).items.push({
            id,
            name,
            price: extraPrice,
            isRequired
        });
    });

    return {
        mandatory: Array.from(mandMap.values()),
        optional: Array.from(optMap.values())
    };
});

function scrollChipIntoView(catId) {
    const row = chipsRowRef.value;
    if (!row) return;
    const chips = row.querySelectorAll('[data-chip-id]');
    let targetChip = null;
    for (const el of chips) {
        if (el.getAttribute('data-chip-id') === catId) {
            targetChip = el;
            break;
        }
    }
    if (!targetChip) return;
    const targetLeft = targetChip.offsetLeft - (row.clientWidth / 2) + (targetChip.offsetWidth / 2);
    row.scrollTo({
        left: Math.max(0, targetLeft),
        behavior: 'smooth'
    });
}

let scrollRafId = null;
let scrollHostEl = null;

function updateVisibleCategoryFromScroll() {
    if (!stickyBarRef.value || stickyBarRef.value.offsetParent === null || !isDefaultAll.value) return;
    const host = scrollHostEl || document.getElementById('main-container');
    if (!host) return;

    const displayRoot = document.getElementById('display-view');
    if (!displayRoot) return;

    const sections = Array.from(displayRoot.querySelectorAll('[data-display-cat]'));
    if (sections.length === 0) return;

    let nextCat = 'Todos';
    if (host.scrollTop >= 40) {
        const atBottom = (host.scrollTop + host.clientHeight) >= (host.scrollHeight - 24);
        if (atBottom) {
            nextCat = sections[sections.length - 1].getAttribute('data-display-cat') || 'Todos';
        } else {
            const stickyBottom = stickyBarRef.value.getBoundingClientRect().bottom + 14;
            for (const sec of sections) {
                if (sec.getBoundingClientRect().top <= stickyBottom) {
                    nextCat = sec.getAttribute('data-display-cat') || nextCat;
                } else {
                    break;
                }
            }
        }
    }

    if (nextCat !== visibleCat.value) {
        visibleCat.value = nextCat;
        scrollChipIntoView(nextCat);
    }
}

function handleDisplayScroll() {
    if (scrollRafId !== null) return;
    scrollRafId = window.requestAnimationFrame(() => {
        scrollRafId = null;
        updateVisibleCategoryFromScroll();
    });
}

function setCat(cat) {
    activeCat.value = cat;
    visibleCat.value = cat;
    nextTick(() => {
        scrollChipIntoView(cat);
        const host = scrollHostEl || document.getElementById('main-container');
        if (host && stickyBarRef.value && host.scrollTop > stickyBarRef.value.offsetTop) {
            host.scrollTo({
                top: stickyBarRef.value.offsetTop,
                behavior: 'smooth'
            });
        }
    });
}

watch([activeCat, searchTerm], () => {
    if (isDefaultAll.value) {
        nextTick(() => updateVisibleCategoryFromScroll());
    }
});
function openGps() { if (window.openGpsModal) window.openGpsModal(); }
function onDishImgError(e) {
    const img = e?.target;
    if (img && !img.dataset.fallbackApplied) {
        img.dataset.fallbackApplied = '1';
        img.src = '/img/noimage.png';
    }
}

function openImagePreview(product) {
    if (!product) return;
    imageModalProduct.value = product;
}
function closeImagePreview() {
    imageModalProduct.value = null;
}
function openDishOptions(product) {
    if (!product) return;
    detailModalProduct.value = product;
}
function closeDishOptions() {
    detailModalProduct.value = null;
}
function openImageFromDetail() {
    if (!detailModalProduct.value) return;
    imageModalProduct.value = detailModalProduct.value;
}

function handleEscapeKey(e) {
    if (e.key !== 'Escape') return;
    if (imageModalProduct.value) {
        closeImagePreview();
        e.preventDefault();
        return;
    }
    if (detailModalProduct.value) {
        closeDishOptions();
        e.preventDefault();
    }
}

onMounted(async () => {
    window.addEventListener('keydown', handleEscapeKey);
    scrollHostEl = document.getElementById('main-container');
    if (scrollHostEl) {
        scrollHostEl.addEventListener('scroll', handleDisplayScroll, { passive: true });
    }
    if (!state.topDishes7d || state.topDishes7d.length === 0) {
        try { state.topDishes7d = await getTopDishes7d(); } catch (e) { state.topDishes7d = []; }
    }
    if (!state.toppings || state.toppings.length === 0) {
        try { state.toppings = await getToppings(); } catch (_) {}
    }
    nextTick(() => updateVisibleCategoryFromScroll());
});

onUnmounted(() => {
    window.removeEventListener('keydown', handleEscapeKey);
    if (scrollHostEl) {
        scrollHostEl.removeEventListener('scroll', handleDisplayScroll);
    }
    if (scrollRafId !== null) {
        window.cancelAnimationFrame(scrollRafId);
        scrollRafId = null;
    }
});
</script>

<template>
    <div id="display-welcome"
        class="mb-5 rounded-3xl p-4 text-white shadow-xl relative overflow-hidden slide-up flex flex-col items-center justify-center text-center bg-gray-900 bg-cover bg-center"
        :style="bannerUrl ? { backgroundImage: `url(${bannerUrl})` } : {}">
        <div class="absolute inset-0 bg-black/60 z-0"></div>
        <button type="button" @click="openGps" aria-label="Abrir GPS"
            class="absolute top-4 left-4 z-20 w-12 h-12 rounded-full bg-white/20 hover:bg-white/40 transition-colors backdrop-blur-md flex items-center justify-center border border-white/30 text-white group"
            title="Ver Dirección">
            <i class="fas fa-map-marker-alt text-2xl group-hover:scale-110 transition-transform drop-shadow-md"></i>
        </button>
        <h2 class="text-2xl font-bold mb-2 relative z-10 drop-shadow-md mt-8 md:mt-2">Bienvenido a <span class="drop-shadow-md">{{ restaurantName }}</span></h2>
        <p class="text-gray-200 text-lg relative z-10 max-w-lg drop-shadow-md mb-2 md:mb-2">Explora nuestro menú.</p>
        <div class="z-20 flex gap-4">
            <a v-show="sn.instagram" :href="sn.instagram" target="_blank" class="w-10 h-10 rounded-full bg-gradient-to-tr from-yellow-400 via-pink-500 to-purple-600 flex items-center justify-center text-white hover:scale-110 transition-transform shadow-lg border border-white/20"><i class="fab fa-instagram text-lg"></i></a>
            <a v-show="sn.facebook" :href="sn.facebook" target="_blank" class="w-10 h-10 rounded-full bg-blue-600 flex items-center justify-center text-white hover:scale-110 transition-transform shadow-lg border border-white/20"><i class="fab fa-facebook-f text-lg"></i></a>
            <a v-show="sn.tiktok" :href="sn.tiktok" target="_blank" class="w-10 h-10 rounded-full bg-gray-900 flex items-center justify-center text-white hover:scale-110 transition-transform shadow-lg border border-white/20"><i class="fab fa-tiktok text-lg"></i></a>
        </div>
        <div class="mt-2 scale-125 origin-center relative z-10 inline-flex items-center gap-2 px-3 py-1 rounded-full text-xs font-bold uppercase tracking-wider w-fit"
            :class="isOpen ? 'bg-green-500 text-white' : 'bg-red-500 text-white'">
            <div class="w-2 h-2 rounded-full bg-white" :class="isOpen ? 'animate-pulse' : ''"></div>
            <span>{{ isOpen ? 'Abierto' : 'Cerrado' }}</span>
        </div>
    </div>

    <div ref="stickyBarRef" class="display-sticky-bar z-30 sticky -mx-6 mb-4 px-6 transition-colors">
        <div class="px-2 pt-3 pb-1 relative">
            <i class="fas fa-search absolute left-6 top-6 text-gray-400"></i>
            <input v-model="searchTerm" type="text" placeholder="Buscar plato..."
                class="w-full px-[3rem] py-2.5 rounded-xl border border-gray-200 bg-white/90 text-sm focus:outline-none focus:ring-2 focus:ring-orange-300 focus:border-orange-300 transition-all shadow-sm">
        </div>
        <div ref="chipsRowRef" class="flex gap-3 overflow-x-auto py-2 pl-2 no-scrollbar">
            <button v-for="cat in categoryChips" :key="cat.id" type="button" :data-chip-id="cat.id" @click="setCat(cat.id)"
                class="filter-chip shrink-0" :class="[cat.cls, { active: (isDefaultAll ? visibleCat : activeCat) === cat.id }]">
                <i v-if="cat.icon" class="fas" :class="cat.icon"></i>{{ cat.label }}
            </button>
        </div>
    </div>

    <div v-show="isDefaultAll && (promoDishes.length > 0 || recDishes.length > 0 || topDishes.length > 0)" class="space-y-4 mb-5">
        <div v-if="promoDishes.length > 0" data-display-cat="🔥 Promos" class="display-category-box">
            <div class="flex items-center justify-between mb-2.5 px-1">
                <div class="flex items-center gap-3">
                    <span class="w-9 h-9 rounded-xl bg-red-100 text-red-600 flex items-center justify-center text-base shadow-sm"><i class="fas fa-fire"></i></span>
                    <div><h3 class="font-extrabold text-lg menu-category-title tracking-tight">Promociones Especiales</h3><p class="text-xs text-gray-400">Precios especiales de oferta</p></div>
                </div>
                <span class="text-xs font-bold px-3 py-1 rounded-full bg-red-100 text-red-700">¡Imperdible!</span>
            </div>
            <div class="display-cards-grid">
                <DisplayCard v-for="p in promoDishes" :key="p.id" :p="p" :is-promo="true" @open="openDishOptions(p)" @open-image="openImagePreview(p)" />
            </div>
        </div>

        <div v-if="recDishes.length > 0" data-display-cat="⭐ Recomendados" class="display-category-box">
            <div class="flex items-center justify-between mb-2.5 px-1">
                <div class="flex items-center gap-3">
                    <span class="w-9 h-9 rounded-xl bg-amber-100 text-amber-600 flex items-center justify-center text-base shadow-sm"><i class="fas fa-star"></i></span>
                    <div><h3 class="font-extrabold text-lg menu-category-title tracking-tight">Recomendados de la Casa</h3><p class="text-xs text-gray-400">Las mejores sugerencias del chef</p></div>
                </div>
                <span class="text-xs font-bold px-3 py-1 rounded-full bg-amber-100 text-amber-700">Sugerencia</span>
            </div>
            <div class="display-cards-grid">
                <DisplayCard v-for="p in recDishes" :key="p.id" :p="p" :is-rec="true" @open="openDishOptions(p)" @open-image="openImagePreview(p)" />
            </div>
        </div>

        <div v-if="topDishes.length > 0" data-display-cat="🏆 Más Pedidos" class="display-category-box">
            <div class="flex items-center justify-between mb-2.5 px-1">
                <div class="flex items-center gap-3">
                    <span class="w-9 h-9 rounded-xl bg-orange-100 text-orange-600 flex items-center justify-center text-base shadow-sm"><i class="fas fa-trophy"></i></span>
                    <div><h3 class="font-extrabold text-lg menu-category-title tracking-tight">Los Más Pedidos</h3><p class="text-xs text-gray-400">Favoritos de los últimos 7 días</p></div>
                </div>
                <span class="text-xs font-bold px-3 py-1 rounded-full bg-orange-100 text-orange-700">Tendencia</span>
            </div>
            <div class="display-cards-grid">
                <DisplayCard v-for="(p, idx) in topDishes" :key="p.id" :p="p" :is-top="true" :rank="idx + 1" @open="openDishOptions(p)" @open-image="openImagePreview(p)" />
            </div>
        </div>
    </div>

    <!-- Encabezado general si no es Todos o si hay búsqueda activa -->
    <div v-if="!isDefaultAll" class="flex items-center justify-between mb-3 px-1">
        <h3 class="font-extrabold text-xl menu-category-title tracking-tight">{{ regularTitle }}</h3>
        <span class="text-xs font-bold px-3 py-1 rounded-full bg-gray-100 text-gray-600">{{ filteredProducts.length }} platos</span>
    </div>

    <!-- Sin platos disponibles -->
    <div v-if="groupedProducts.length === 0" class="col-span-full text-center py-10 opacity-60 text-gray-400 font-medium">
        Sin platos disponibles en esta selección.
    </div>

    <!-- Lista de platos agrupada por categoría -->
    <div v-else class="space-y-4 pb-16">
        <section v-for="group in groupedProducts" :key="group.category" :data-display-cat="group.category" class="display-category-box">
            <div class="display-cat-title-wrap">
                <CategoryIcon v-if="group.icon" :name="group.icon" :size="22" class="text-[var(--system-primary,#ea580c)] shrink-0" />
                <h3 class="display-cat-title font-bold text-lg menu-category-title tracking-tight" :title="group.category">{{ group.category }}</h3>
            </div>
            <div :class="['display-cards-grid', group.products.length <= 1 ? 'is-single-row' : '']">
                <DisplayCard v-for="p in group.products" :key="p.id" :p="p" @open="openDishOptions(p)" @open-image="openImagePreview(p)" />
            </div>
        </section>
    </div>

    <div class="flex justify-center py-6 mt-4 border-t border-gray-200/20">
        <a href="https://www.digidan.co" target="_blank" rel="noopener noreferrer" class="opacity-60 hover:opacity-100 transition-opacity">
            <img src="/img/ceo.webp" alt="Powered by Digidan.co" style="width: 100px; height: auto;">
        </a>
    </div>

    <!-- Modal de Detalle, Variantes y Toppings (solo lectura para Display) -->
    <Teleport to="body">
        <div v-if="detailModalProduct" class="display-modal-backdrop" @click="closeDishOptions">
            <div class="display-modal-card" @click.stop>
                <button type="button" class="display-modal-close" aria-label="Cerrar" @click="closeDishOptions">
                    <i class="fas fa-times"></i>
                </button>

                <div class="display-modal-header">
                    <button type="button" class="display-modal-thumb-btn" title="Ampliar imagen" @click="openImageFromDetail">
                        <img
                            :src="detailModalProduct.img || '/img/noimage.png'"
                            @error="onDishImgError"
                            :alt="detailModalProduct.name"
                            class="display-modal-thumb"
                        >
                        <span class="display-modal-thumb-zoom"><i class="fas fa-expand"></i></span>
                    </button>
                    <div class="display-modal-head-info">
                        <div class="flex items-center gap-1.5 flex-wrap mb-1">
                            <span class="bg-orange-100 text-orange-700 px-2.5 py-0.5 rounded-full text-[10px] font-bold uppercase tracking-wide">
                                {{ detailModalProduct.category }}
                            </span>
                            <span v-if="detailPricing.badge" class="bg-red-100 text-red-700 px-2.5 py-0.5 rounded-full text-[10px] font-bold">
                                {{ detailPricing.badge }}
                            </span>
                            <span v-else-if="detailModalProduct.is_recommended" class="bg-amber-100 text-amber-800 px-2.5 py-0.5 rounded-full text-[10px] font-bold">
                                Recomendado
                            </span>
                        </div>
                        <h3 class="text-lg font-extrabold text-gray-900 leading-tight">{{ detailModalProduct.name }}</h3>
                    </div>
                </div>

                <div class="display-modal-body custom-scroll">
                    <p v-if="detailModalProduct.desc && detailModalProduct.desc.trim()" class="text-sm text-gray-600 leading-relaxed mb-4">
                        {{ detailModalProduct.desc }}
                    </p>

                    <!-- Variantes / Tamaños -->
                    <div v-if="detailVariants.length > 0" class="display-options-box mb-4">
                        <h4 class="display-options-title text-indigo-800">
                            <i class="fas fa-layer-group"></i> Variantes / Tamaños
                        </h4>
                        <ul class="space-y-1.5">
                            <li v-for="v in detailVariants" :key="v.id" class="display-option-row">
                                <span class="flex items-center gap-1.5 text-sm font-semibold text-gray-800">
                                    <span>{{ v.name }}</span>
                                    <span v-if="v.isDefault" class="text-[10px] font-bold bg-indigo-100 text-indigo-700 px-1.5 py-0.5 rounded">Base</span>
                                </span>
                                <span class="flex items-center gap-1.5 text-sm font-extrabold">
                                    <span v-if="v.isPromo" class="text-xs text-gray-400 line-through font-normal">{{ formatMoney(v.regularPrice) }}</span>
                                    <span :class="v.isPromo ? 'text-red-600' : 'text-gray-900'">{{ formatMoney(v.finalPrice) }}</span>
                                </span>
                            </li>
                        </ul>
                    </div>

                    <!-- Toppings Obligatorios -->
                    <div v-if="detailToppings.mandatory.length > 0" class="display-options-box is-mandatory mb-4">
                        <h4 class="display-options-title text-orange-800">
                            <i class="fas fa-check-circle"></i> Opciones / Toppings Incluidos
                        </h4>
                        <div v-for="grp in detailToppings.mandatory" :key="'mand-' + grp.name" class="mb-2.5 last:mb-0">
                            <p class="text-[11px] font-bold uppercase tracking-wider text-gray-500 mb-1">{{ grp.name }} (Obligatorio)</p>
                            <ul class="space-y-1">
                                <li v-for="item in grp.items" :key="item.id" class="display-option-row">
                                    <span class="text-xs font-semibold text-gray-800">{{ item.name }}</span>
                                    <span class="text-[11px] font-bold text-emerald-700">
                                        Incluido<span v-if="item.price > 0" class="text-gray-500 font-medium"> (Extra +{{ formatMoney(item.price) }})</span>
                                    </span>
                                </li>
                            </ul>
                        </div>
                    </div>

                    <!-- Toppings Opcionales / Adicionales -->
                    <div v-if="detailToppings.optional.length > 0" class="display-options-box is-optional">
                        <h4 class="display-options-title text-amber-800">
                            <i class="fas fa-cookie-bite"></i> Toppings / Adiciones Opcionales
                        </h4>
                        <div v-for="grp in detailToppings.optional" :key="'opt-' + grp.name" class="mb-2.5 last:mb-0">
                            <p class="text-[11px] font-bold uppercase tracking-wider text-gray-500 mb-1">{{ grp.name }}</p>
                            <ul class="space-y-1">
                                <li v-for="item in grp.items" :key="item.id" class="display-option-row">
                                    <span class="text-xs font-semibold text-gray-800">{{ item.name }}</span>
                                    <span class="text-xs font-extrabold text-amber-800">
                                        {{ item.price > 0 ? `+${formatMoney(item.price)}` : 'Incluido' }}
                                    </span>
                                </li>
                            </ul>
                        </div>
                    </div>
                </div>

                <div class="display-modal-footer">
                    <div>
                        <span class="text-[10px] font-bold text-gray-400 uppercase tracking-widest block">
                            {{ detailVariants.length > 0 ? 'Precio desde' : 'Precio' }}
                        </span>
                        <div class="flex items-baseline gap-2">
                            <span class="text-2xl font-extrabold" :class="detailPricing.hasDiscount ? 'text-red-600' : 'text-gray-900'">
                                {{ formatMoney(detailPricing.finalPrice) }}
                            </span>
                            <span v-if="detailPricing.hasDiscount" class="text-xs text-gray-400 line-through">
                                {{ formatMoney(detailPricing.basePrice) }}
                            </span>
                        </div>
                    </div>
                    <button type="button" class="display-footer-img-btn" @click="openImageFromDetail">
                        <i class="fas fa-image"></i>
                        <span>Ver imagen</span>
                    </button>
                </div>
            </div>
        </div>
    </Teleport>

    <!-- Modal de Imagen Ampliada -->
    <Teleport to="body">
        <div v-if="imageModalProduct" class="display-image-backdrop" @click="closeImagePreview">
            <div class="display-image-dialog" @click.stop>
                <button type="button" class="display-image-close" aria-label="Cerrar imagen" @click="closeImagePreview">
                    <i class="fas fa-times"></i>
                </button>
                <img
                    :src="imageModalProduct.img || '/img/noimage.png'"
                    @error="onDishImgError"
                    :alt="imageModalProduct.name"
                    class="display-image-full"
                >
                <div class="display-image-caption">
                    <span class="font-bold text-white text-sm sm:text-base">{{ imageModalProduct.name }}</span>
                    <span class="text-xs text-gray-300">{{ imageModalProduct.category }}</span>
                </div>
            </div>
        </div>
    </Teleport>
</template>

<style scoped>
.display-sticky-bar {
    top: 0;
    padding-top: env(safe-area-inset-top, 0px);
    background-color: transparent;
}

.display-category-box {
    border: none;
    border-radius: 0;
    background-color: transparent;
    padding: 0.25rem 0 0.75rem;
    box-shadow: none;
    border-bottom: 1px solid rgba(17, 24, 39, 0.06);
}

.display-cat-title-wrap {
    display: flex;
    align-items: center;
    gap: 0.5rem;
    min-width: 0;
    margin-bottom: 0.6rem;
}

.display-cat-title {
    margin: 0;
    min-width: 0;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
}

.display-cards-grid {
    display: grid;
    grid-auto-flow: column;
    grid-template-rows: repeat(2, minmax(0, auto));
    grid-auto-columns: 278px;
    gap: 0.6rem;
    overflow-x: auto;
    overflow-y: hidden;
    padding-bottom: 0.5rem;
    scroll-snap-type: x proximity;
    -webkit-overflow-scrolling: touch;
}

.display-cards-grid.is-single-row {
    grid-template-rows: minmax(0, auto);
}

.display-cards-grid::-webkit-scrollbar {
    height: 6px;
}

.display-cards-grid::-webkit-scrollbar-track {
    background: rgba(17, 24, 39, 0.04);
    border-radius: 9999px;
}

.display-cards-grid::-webkit-scrollbar-thumb {
    background: rgba(17, 24, 39, 0.16);
    border-radius: 9999px;
}

.display-cards-grid::-webkit-scrollbar-thumb:hover {
    background: rgba(17, 24, 39, 0.28);
}

@media (min-width: 640px) {
    .display-cards-grid {
        grid-auto-columns: 310px;
    }
}

@media (min-width: 1280px) {
    .display-cards-grid {
        grid-auto-columns: 332px;
    }
}

/* Modal de Detalle, Variantes y Toppings */
.display-modal-backdrop {
    position: fixed;
    inset: 0;
    z-index: 90;
    background-color: rgba(0, 0, 0, 0.55);
    backdrop-filter: blur(6px);
    -webkit-backdrop-filter: blur(6px);
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 1rem;
}

.display-modal-card {
    position: relative;
    width: 100%;
    max-width: 32rem;
    max-height: 88vh;
    background-color: #ffffff;
    border-radius: 1.5rem;
    box-shadow: 0 25px 50px -12px rgba(0, 0, 0, 0.25);
    display: flex;
    flex-direction: column;
    overflow: hidden;
}

.display-modal-close {
    position: absolute;
    top: 0.85rem;
    right: 0.85rem;
    z-index: 10;
    width: 2.15rem;
    height: 2.15rem;
    border-radius: 9999px;
    background-color: #f3f4f6;
    color: #4b5563;
    display: flex;
    align-items: center;
    justify-content: center;
    cursor: pointer;
    transition: background-color 0.15s ease, color 0.15s ease;
}

.display-modal-close:hover {
    background-color: #fee2e2;
    color: #dc2626;
}

.display-modal-header {
    display: flex;
    align-items: center;
    gap: 0.85rem;
    padding: 1.1rem 3rem 0.9rem 1.1rem;
    border-bottom: 1px solid #f3f4f6;
    background-color: #fafafa;
}

.display-modal-thumb-btn {
    position: relative;
    width: 4.25rem;
    height: 4.25rem;
    border-radius: 0.9rem;
    overflow: hidden;
    flex-shrink: 0;
    border: 1px solid #e5e7eb;
    background-color: #f3f4f6;
    cursor: pointer;
}

.display-modal-thumb {
    width: 100%;
    height: 100%;
    object-fit: cover;
}

.display-modal-thumb-zoom {
    position: absolute;
    bottom: 0.25rem;
    right: 0.25rem;
    width: 1.35rem;
    height: 1.35rem;
    border-radius: 0.35rem;
    background-color: rgba(17, 24, 39, 0.72);
    color: #ffffff;
    font-size: 0.62rem;
    display: flex;
    align-items: center;
    justify-content: center;
}

.display-modal-head-info {
    min-width: 0;
    flex: 1;
}

.display-modal-body {
    padding: 1.1rem;
    overflow-y: auto;
    flex: 1;
}

.display-options-box {
    border: 1px solid #e5e7eb;
    border-radius: 0.9rem;
    padding: 0.75rem 0.85rem;
    background-color: #f9fafb;
}

.display-options-box.is-mandatory {
    border-color: #fed7aa;
    background-color: #fff7ed;
}

.display-options-box.is-optional {
    border-color: #fde68a;
    background-color: #fffbeb;
}

.display-options-title {
    font-size: 0.75rem;
    font-weight: 800;
    text-transform: uppercase;
    letter-spacing: 0.04em;
    display: flex;
    align-items: center;
    gap: 0.4rem;
    margin-bottom: 0.55rem;
}

.display-option-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 0.75rem;
    background-color: rgba(255, 255, 255, 0.85);
    border: 1px solid rgba(229, 231, 235, 0.85);
    border-radius: 0.6rem;
    padding: 0.4rem 0.6rem;
}

.display-modal-footer {
    padding: 0.85rem 1.1rem;
    border-top: 1px solid #f3f4f6;
    background-color: #ffffff;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 0.75rem;
}

.display-footer-img-btn {
    display: inline-flex;
    align-items: center;
    gap: 0.4rem;
    padding: 0.5rem 0.9rem;
    border-radius: 0.75rem;
    font-size: 0.78rem;
    font-weight: 700;
    background-color: #f3f4f6;
    color: #374151;
    border: 1px solid #e5e7eb;
    cursor: pointer;
    transition: background-color 0.15s ease;
}

.display-footer-img-btn:hover {
    background-color: #e5e7eb;
}

/* Modal de Imagen Ampliada */
.display-image-backdrop {
    position: fixed;
    inset: 0;
    z-index: 100;
    background-color: rgba(0, 0, 0, 0.82);
    backdrop-filter: blur(6px);
    -webkit-backdrop-filter: blur(6px);
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 1rem;
}

.display-image-dialog {
    position: relative;
    max-width: 92vw;
    max-height: 90vh;
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 0.6rem;
}

.display-image-close {
    position: absolute;
    top: 0.65rem;
    right: 0.65rem;
    width: 2.3rem;
    height: 2.3rem;
    border-radius: 9999px;
    background-color: rgba(0, 0, 0, 0.6);
    color: #ffffff;
    display: flex;
    align-items: center;
    justify-content: center;
    cursor: pointer;
    border: 1px solid rgba(255, 255, 255, 0.25);
    transition: background-color 0.15s ease;
}

.display-image-close:hover {
    background-color: rgba(220, 38, 38, 0.85);
}

.display-image-full {
    max-width: 90vw;
    max-height: 78vh;
    border-radius: 1rem;
    object-fit: contain;
    background-color: #111827;
    box-shadow: 0 25px 50px -12px rgba(0, 0, 0, 0.5);
}

.display-image-caption {
    display: flex;
    flex-direction: column;
    align-items: center;
    text-align: center;
}
</style>
