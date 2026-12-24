<script setup>
import { ref, computed, watch } from 'vue';
import { state } from '@/legacy/core/state.js';
import { formatMoney } from '@/legacy/utils/helpers.js';
import { importProductsCSV, importCategoriesCSV, exportProductsCSV, exportCategoriesCSV } from '@/legacy/services/product-service.js';
import { populateDishFormExtensions, resetDishToppingsConfig } from '@/legacy/features/toppings-manager.js';
import { resetDishVariantsConfig } from '@/legacy/features/variants-manager.js';
import { toast } from '@/legacy/components/ui.js';
import CategoryIcon from '@/components/CategoryIcon.vue';

const activeSubtab = ref('dishes');
const prodSearch = ref('');
const selectedCategory = ref('');
const productsPage = ref(1);
const categoriesPage = ref(1);
const PER_PAGE = 14;
const importingProducts = ref(false);
const importingCategories = ref(false);

watch([prodSearch, selectedCategory], () => {
    productsPage.value = 1;
});

const filteredProducts = computed(() => {
    let list = state.products || [];
    if (selectedCategory.value) {
        const selectedCatObj = (state.categories || []).find(
            c => String(c.id) === String(selectedCategory.value)
        );
        list = list.filter(p =>
            String(p.category) === String(selectedCategory.value) ||
            (selectedCatObj && String(p.category) === String(selectedCatObj.name))
        );
    }
    const s = prodSearch.value.toLowerCase().trim();
    if (!s) return list;
    return list.filter(p => (p.name || '').toLowerCase().includes(s));
});
const filteredCategories = computed(() => state.categories || []);

const productTotalPages = computed(() => Math.ceil(filteredProducts.value.length / PER_PAGE) || 1);
const categoryTotalPages = computed(() => Math.ceil(filteredCategories.value.length / PER_PAGE) || 1);

const productPageItems = computed(() => {
    const start = (productsPage.value - 1) * PER_PAGE;
    return filteredProducts.value.slice(start, start + PER_PAGE);
});
const categoryPageItems = computed(() => {
    const start = (categoriesPage.value - 1) * PER_PAGE;
    return filteredCategories.value.slice(start, start + PER_PAGE);
});

function onThumbError(e) {
    const img = e?.target;
    if (img && !img.dataset.fallbackApplied) {
        img.dataset.fallbackApplied = '1';
        img.src = '/img/placeholder-dish.svg';
    }
}

function isAvailable(p) { return p.available !== 0 && p.available !== false; }
function catName(p) {
    return (state.categories || []).find(c => c.id === p.category || c.name === p.category)?.name || p.category || 'General';
}
function productCount(c) {
    return (state.products || []).filter(p => p.category === c.id || p.category === c.name).length;
}

function onToggleRec(p, checked) { if (window.toggleProductRecommended) window.toggleProductRecommended(p.id, checked); }
function onTogglePromo(p, checked) { if (window.toggleProductPromo) window.toggleProductPromo(p.id, checked); }
function onToggleAvail(p, checked) { if (window.toggleProductAvailability) window.toggleProductAvailability(p.id, checked); }
function editProduct(p) {
    prodSearch.value = '';
    if (window.openEditProductModal) window.openEditProductModal(p.id);
}
function duplicateProduct(p) {
    prodSearch.value = '';
    if (window.openDuplicateProductModal) window.openDuplicateProductModal(p.id);
}
function deleteProduct(p) { if (window.deleteProductRow) window.deleteProductRow(p.id); }
function editCategory(c) { if (window.openEditCategoryModal) window.openEditCategoryModal(c.id, c.name, c.icon || ''); }
function deleteCategory(c) { if (window.deleteCategoryRow) window.deleteCategoryRow(c.id); }
function viewCategoryProducts(c) { if (window.openCategoryProductsModal) window.openCategoryProductsModal(c.id, c.name); }

function newProduct() {
    const $ = (id) => document.getElementById(id);
    const form = $('prod-form');
    if (form) form.reset();
    if ($('p-id')) $('p-id').value = '';
    if ($('p-name')) $('p-name').value = '';
    if ($('p-desc')) $('p-desc').value = '';
    if ($('p-price')) $('p-price').value = '';
    const sel = $('p-cat');
    if (sel) {
        sel.innerHTML = (state.categories || []).map(c => `<option value="${c.id}">${c.name}</option>`).join('');
        if (selectedCategory.value) {
            sel.value = selectedCategory.value;
        }
    }
    const toggle = $('p-available');
    if (toggle) toggle.checked = true;
    if ($('p-delete-img')) $('p-delete-img').value = '';
    if ($('p-file')) $('p-file').value = '';
    if ($('btn-delete-img')) $('btn-delete-img').classList.add('hidden');
    const imgContainer = $('p-current-img-container');
    if (imgContainer) imgContainer.classList.add('hidden');
    if ($('btn-save-prod')) $('btn-save-prod').innerText = 'Guardar';
    resetDishToppingsConfig();
    resetDishVariantsConfig();
    populateDishFormExtensions({});
    if ($('product-modal')) $('product-modal').classList.remove('hidden');
}

function newCategory() {
    const $ = (id) => document.getElementById(id);
    if ($('cat-id')) $('cat-id').value = '';
    const form = $('cat-form');
    if (form) form.reset();
    if (window.renderCategoryIconPicker) window.renderCategoryIconPicker('');
    if ($('btn-save-cat')) $('btn-save-cat').innerText = 'Guardar';
    if ($('cat-modal')) $('cat-modal').classList.remove('hidden');
}

function exportProducts() { exportProductsCSV(); }
function exportCategories() { exportCategoriesCSV(); }

async function onImportProducts(e) {
    const file = e.target.files[0];
    if (!file) return;
    if (!file.name.endsWith('.csv')) { toast('Por favor selecciona un archivo CSV', 'error'); return; }
    importingProducts.value = true;
    try {
        const res = await importProductsCSV(file);
        toast(res.message || 'Productos importados correctamente', 'success');
    } catch (err) {
        console.error(err);
        toast('Error al importar productos', 'error');
    } finally {
        importingProducts.value = false;
        e.target.value = '';
    }
}
async function onImportCategories(e) {
    const file = e.target.files[0];
    if (!file) return;
    if (!file.name.endsWith('.csv')) { toast('Por favor selecciona un archivo CSV', 'error'); return; }
    importingCategories.value = true;
    try {
        const res = await importCategoriesCSV(file);
        toast(res.message || 'Categorías importadas correctamente', 'success');
    } catch (err) {
        console.error(err);
        toast('Error al importar categorías', 'error');
    } finally {
        importingCategories.value = false;
        e.target.value = '';
    }
}
</script>

<template>
    <!-- Sub-Tabs -->
    <div class="flex items-center justify-between bg-white p-3 rounded-2xl shadow-sm border border-gray-100 flex-wrap gap-3">
        <div class="inline-flex bg-gray-100/90 p-1 rounded-xl text-xs font-semibold gap-1.5">
            <button type="button" @click="activeSubtab = 'dishes'; productsPage = 1"
                class="px-3.5 py-1.5 rounded-lg transition-all text-xs font-bold shadow-sm flex items-center gap-1.5 cursor-pointer"
                :class="activeSubtab === 'dishes' ? 'btn-system-primary' : 'text-gray-600 hover:text-gray-900 hover:bg-white'">
                <i class="fas fa-utensils"></i><span>Gestión de Platos</span>
            </button>
            <button type="button" @click="activeSubtab = 'categories'; categoriesPage = 1"
                class="px-3.5 py-1.5 rounded-lg transition-all text-xs font-bold flex items-center gap-1.5 cursor-pointer"
                :class="activeSubtab === 'categories' ? 'btn-system-primary' : 'text-gray-600 hover:text-gray-900 hover:bg-white'">
                <i class="fas fa-tags text-xs"></i><span>Gestión de Categorías</span>
            </button>
        </div>
    </div>

    <!-- Dishes -->
    <div v-show="activeSubtab === 'dishes'" class="space-y-4">
        <div class="flex flex-col sm:flex-row justify-between items-start sm:items-center mb-4 gap-4">
            <div class="products-filters-row">
                <div class="products-search-wrap relative">
                    <i class="fas fa-search absolute left-3 top-1/2 -translate-y-1/2 text-gray-400"></i>
                    <input v-model="prodSearch" type="text" placeholder="Buscar plato..."
                        class="w-full pl-10 pr-3 py-2 border border-gray-200 rounded-xl outline-none focus:border-blue-500 focus:ring-2 focus:ring-blue-100 transition-all text-sm">
                </div>
                <select v-model="selectedCategory" aria-label="Filtrar por categoría"
                    class="products-category-select py-2 px-3 border border-gray-200 rounded-xl bg-white text-gray-700 outline-none focus:border-blue-500 focus:ring-2 focus:ring-blue-100 transition-all text-sm font-medium cursor-pointer">
                    <option value="">Todas las categorías</option>
                    <option v-for="c in filteredCategories" :key="c.id" :value="c.id">{{ c.name }}</option>
                </select>
            </div>
            <div class="flex gap-2 w-full sm:w-auto">
                <button type="button" @click="exportProducts" class="btn-import-export px-4 py-2.5 rounded-xl shadow-xs flex items-center gap-2 transition-transform hover:scale-105 justify-center text-xs cursor-pointer font-bold"><i class="fas fa-file-export"></i> Exportar</button>
                <button type="button" @click="$refs.prodFile.click()" class="btn-import-export px-4 py-2.5 rounded-xl shadow-xs flex items-center gap-2 transition-transform hover:scale-105 justify-center text-xs cursor-pointer font-bold">
                    <i v-if="importingProducts" class="fas fa-spinner fa-spin"></i><i v-else class="fas fa-file-import"></i> Importar
                </button>
                <input ref="prodFile" type="file" class="hidden" accept=".csv" @change="onImportProducts">
                <button type="button" @click="newProduct" class="btn-system-primary px-4 py-2.5 rounded-xl text-xs font-bold flex items-center justify-center gap-2 transition-all active:scale-95 cursor-pointer shadow-xs"><i class="fas fa-plus"></i> Nuevo Plato</button>
            </div>
        </div>
        <div class="bg-white rounded-2xl shadow-sm border border-gray-100 overflow-hidden overflow-x-auto">
            <table class="w-full text-left text-sm">
                <thead class="bg-gray-50 text-gray-500 uppercase text-[10px] font-bold tracking-wider">
                    <tr>
                        <th class="p-4 products-col-name">Plato y Categoría</th>
                        <th class="p-4 whitespace-nowrap">Precio</th>
                        <th class="p-4 text-center">Toppings / Variantes</th>
                        <th class="p-4 text-center">Recomendado</th>
                        <th class="p-4 text-center">Promoción</th>
                        <th class="p-4 text-center">Disponibilidad</th>
                        <th class="p-4 text-center">Acción</th>
                    </tr>
                </thead>
                <tbody class="divide-y divide-gray-50">
                    <tr v-if="productPageItems.length === 0">
                        <td colspan="7" class="p-4 text-center text-gray-400">No hay platos.</td>
                    </tr>
                    <tr v-for="p in productPageItems" :key="p.id" class="border-b border-gray-50">
                        <td class="p-2 products-col-name">
                            <div class="flex items-center gap-3 min-w-0">
                                <img :src="p.img || '/img/placeholder-dish.svg'" :alt="'Miniatura de ' + p.name" loading="lazy" @error="onThumbError" class="w-9 h-9 rounded-lg bg-gray-100 object-cover shrink-0">
                                <div class="min-w-0 flex-1">
                                    <div class="font-bold text-gray-800 text-xs sm:text-sm truncate">{{ p.name }}</div>
                                    <div class="text-[11px] text-gray-500 flex items-center gap-1 font-medium mt-0.5 truncate"><i class="fas fa-tag text-[9px] text-gray-400 shrink-0"></i> <span class="truncate">{{ catName(p) }}</span></div>
                                </div>
                            </div>
                        </td>
                        <td class="p-2 text-sm font-bold whitespace-nowrap">
                            <div v-if="p.has_variants">
                                <span class="text-[10px] text-gray-400 font-bold block uppercase leading-none">Desde</span>
                                <span>{{ formatMoney(p.price) }}</span>
                            </div>
                            <span v-else>{{ formatMoney(p.price) }}</span>
                        </td>
                        <td class="p-2 text-center">
                            <span v-if="p.has_variants && p.has_toppings" class="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-bold bg-indigo-50 text-indigo-700 border border-indigo-200" title="Variantes y Adiciones">
                                <i class="fas fa-layer-group text-[8px]"></i> + <i class="fas fa-cookie-bite text-[8px]"></i>
                            </span>
                            <span v-else-if="p.has_variants" class="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-bold bg-indigo-50 text-indigo-700 border border-indigo-200" title="Variantes disponibles">
                                <i class="fas fa-layer-group text-[8px]"></i> Variantes
                            </span>
                            <span v-else-if="p.has_toppings" class="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-bold bg-amber-50 text-amber-600 border border-amber-200" title="Adiciones">
                                <i class="fas fa-cookie-bite text-[8px]"></i> Toppings
                            </span>
                            <span v-else class="text-gray-300 text-xs">—</span>
                        </td>
                        <td class="p-2 text-center">
                            <label class="relative inline-flex items-center cursor-pointer">
                                <input type="checkbox" class="sr-only peer" :checked="Boolean(p.is_recommended)" @change="onToggleRec(p, $event.target.checked)">
                                <div class="relative w-9 h-5 bg-gray-200 peer-focus:outline-none rounded-full peer peer-checked:after:translate-x-full peer-checked:after:border-white after:content-[''] after:absolute after:top-[2px] after:left-[2px] after:bg-white after:border-gray-300 after:border after:rounded-full after:h-4 after:w-4 after:transition-all peer-checked:bg-[var(--system-primary)]"></div>
                            </label>
                        </td>
                        <td class="p-2 text-center">
                            <label class="relative inline-flex items-center cursor-pointer">
                                <input type="checkbox" class="sr-only peer" :checked="Boolean(p.is_promo)" @change="onTogglePromo(p, $event.target.checked)">
                                <div class="relative w-9 h-5 bg-gray-200 peer-focus:outline-none rounded-full peer peer-checked:after:translate-x-full peer-checked:after:border-white after:content-[''] after:absolute after:top-[2px] after:left-[2px] after:bg-white after:border-gray-300 after:border after:rounded-full after:h-4 after:w-4 after:transition-all peer-checked:bg-[var(--system-primary)]"></div>
                            </label>
                            <div v-if="p.is_promo && p.promo_price" class="text-[10px] font-bold text-red-500 mt-0.5"><span v-if="p.has_variants" class="text-[9px] text-gray-400 font-normal">Desde </span>{{ formatMoney(p.promo_price) }}</div>
                        </td>
                        <td class="p-2 text-center">
                            <label class="relative inline-flex items-center cursor-pointer">
                                <input type="checkbox" class="sr-only peer" :checked="isAvailable(p)" @change="onToggleAvail(p, $event.target.checked)">
                                <div class="relative w-9 h-5 bg-gray-200 peer-focus:outline-none rounded-full peer peer-checked:after:translate-x-full peer-checked:after:border-white after:content-[''] after:absolute after:top-[2px] after:left-[2px] after:bg-white after:border-gray-300 after:border after:rounded-full after:h-4 after:w-4 after:transition-all peer-checked:bg-[var(--system-primary)]"></div>
                            </label>
                        </td>
                        <td class="p-2 text-center align-middle">
                            <div class="relative inline-block text-left table-action-container">
                                <button type="button" class="table-action-trigger w-8 h-8 rounded-lg flex items-center justify-center text-gray-500 hover:text-gray-800 hover:bg-gray-100 transition-colors focus:outline-none" title="Acciones"><i class="fas fa-ellipsis-v text-xs"></i></button>
                                <div class="table-action-menu hidden absolute right-0 mt-1 w-40 bg-white rounded-xl shadow-xl border border-gray-100 py-1 z-50 text-xs font-medium text-left">
                                    <button type="button" @click="editProduct(p)" class="w-full text-left px-3 py-2 flex items-center gap-2 text-blue-600 hover:bg-blue-50 transition-colors"><i class="fas fa-edit w-4 text-center"></i> <span>Editar Plato</span></button>
                                    <button type="button" @click="duplicateProduct(p)" class="w-full text-left px-3 py-2 flex items-center gap-2 text-gray-700 hover:bg-gray-50 transition-colors"><i class="fas fa-copy w-4 text-center"></i> <span>Duplicar</span></button>
                                    <button type="button" @click="deleteProduct(p)" class="w-full text-left px-3 py-2 flex items-center gap-2 text-red-600 hover:bg-red-50 transition-colors"><i class="fas fa-trash-alt w-4 text-center"></i> <span>Eliminar</span></button>
                                </div>
                            </div>
                        </td>
                    </tr>
                </tbody>
            </table>
        </div>
        <div class="flex justify-between items-center mt-4">
            <button type="button" @click="productsPage = Math.max(1, productsPage - 1)" :disabled="productsPage === 1" class="px-4 py-2 text-xs text-gray-600 rounded-lg hover:bg-gray-200 disabled:opacity-50 disabled:cursor-not-allowed transition-colors"><i class="fas fa-chevron-left mr-1"></i> Anterior</button>
            <span class="text-xs text-gray-400">Página {{ productsPage }} de {{ productTotalPages }}</span>
            <button type="button" @click="productsPage = Math.min(productTotalPages, productsPage + 1)" :disabled="productsPage >= productTotalPages" class="px-4 py-2 text-xs text-gray-600 rounded-lg hover:bg-gray-200 disabled:opacity-50 disabled:cursor-not-allowed transition-colors">Siguiente <i class="fas fa-chevron-right ml-1"></i></button>
        </div>
    </div>

    <!-- Categories -->
    <div v-show="activeSubtab === 'categories'" class="space-y-4">
        <div class="flex justify-end mb-4 gap-2">
            <button type="button" @click="exportCategories" class="btn-import-export px-4 py-2.5 rounded-xl shadow-xs flex items-center gap-2 transition-transform hover:scale-105 text-xs cursor-pointer font-bold"><i class="fas fa-file-export"></i> Exportar</button>
            <button type="button" @click="$refs.catFile.click()" class="btn-import-export px-4 py-2.5 rounded-xl shadow-xs flex items-center gap-2 transition-transform hover:scale-105 text-xs cursor-pointer font-bold">
                <i v-if="importingCategories" class="fas fa-spinner fa-spin"></i><i v-else class="fas fa-file-import"></i> Importar
            </button>
            <input ref="catFile" type="file" class="hidden" accept=".csv" @change="onImportCategories">
            <button type="button" @click="newCategory" class="btn-system-primary px-4 py-2.5 rounded-xl text-xs font-bold flex items-center justify-center gap-2 transition-all active:scale-95 cursor-pointer shadow-xs"><i class="fas fa-folder-plus"></i> Nueva Categoría</button>
        </div>
        <div class="bg-white rounded-3xl shadow-sm border border-gray-100 overflow-hidden overflow-x-auto mb-8">
            <table class="w-full text-left text-sm">
                <thead class="bg-gray-50 text-gray-500 uppercase text-[10px] font-bold tracking-wider">
                    <tr><th class="p-4 categories-col-name">Nombre</th><th class="p-4 text-center">Productos</th><th class="p-4 text-center">Acción</th></tr>
                </thead>
                <tbody class="divide-y divide-gray-50">
                    <tr v-if="categoryPageItems.length === 0">
                        <td colspan="3" class="py-2 px-4 text-center text-gray-400">No hay categorías.</td>
                    </tr>
                    <tr v-for="c in categoryPageItems" :key="c.id" class="border-b border-gray-50">
                        <td class="py-2 px-4 categories-col-name">
                            <span class="inline-flex items-center gap-2">
                                <CategoryIcon v-if="c.icon" :name="c.icon" :size="18" class="text-[var(--system-primary,#ea580c)] shrink-0" />
                                <span>{{ c.name }}</span>
                            </span>
                        </td>
                        <td class="py-2 px-4 text-center">
                            <span class="text-sm font-semibold text-gray-600">{{ productCount(c) }}</span>
                            <button type="button" aria-label="Ver productos" class="ml-1.5 text-blue-500 hover:text-blue-700 transition-colors text-xs" :disabled="productCount(c) === 0" :style="productCount(c) === 0 ? 'opacity:0.3;cursor:not-allowed' : ''" @click="viewCategoryProducts(c)"><i class="fas fa-list"></i></button>
                        </td>
                        <td class="py-2 px-4 text-center">
                            <div class="relative inline-block text-left table-action-container">
                                <button type="button" class="table-action-trigger w-8 h-8 rounded-lg flex items-center justify-center text-gray-500 hover:text-gray-800 hover:bg-gray-100 transition-colors focus:outline-none" title="Acciones"><i class="fas fa-ellipsis-v text-xs"></i></button>
                                <div class="table-action-menu hidden absolute right-0 mt-1 w-36 bg-white rounded-xl shadow-xl border border-gray-100 py-1 z-50 text-xs font-medium text-left">
                                    <button type="button" @click="editCategory(c)" class="w-full text-left px-3 py-2 flex items-center gap-2 text-blue-600 hover:bg-blue-50 transition-colors"><i class="fas fa-edit w-4 text-center"></i> <span>Editar</span></button>
                                    <button type="button" @click="deleteCategory(c)" class="w-full text-left px-3 py-2 flex items-center gap-2 text-red-600 hover:bg-red-50 transition-colors"><i class="fas fa-trash-alt w-4 text-center"></i> <span>Eliminar</span></button>
                                </div>
                            </div>
                        </td>
                    </tr>
                </tbody>
            </table>
        </div>
        <div class="flex justify-between items-center mt-4">
            <button type="button" @click="categoriesPage = Math.max(1, categoriesPage - 1)" :disabled="categoriesPage === 1" class="px-4 py-2 text-xs text-gray-600 rounded-lg hover:bg-gray-200 disabled:opacity-50 disabled:cursor-not-allowed transition-colors"><i class="fas fa-chevron-left mr-1"></i> Anterior</button>
            <span class="text-xs text-gray-400">Página {{ categoriesPage }} de {{ categoryTotalPages }}</span>
            <button type="button" @click="categoriesPage = Math.min(categoryTotalPages, categoriesPage + 1)" :disabled="categoriesPage >= categoryTotalPages" class="px-4 py-2 text-xs text-gray-600 rounded-lg hover:bg-gray-200 disabled:opacity-50 disabled:cursor-not-allowed transition-colors">Siguiente <i class="fas fa-chevron-right ml-1"></i></button>
        </div>
    </div>
</template>

<style scoped>
.products-filters-row {
    display: flex;
    align-items: center;
    gap: 0.5rem;
    width: 100%;
}

.products-search-wrap {
    flex: 5 1 0%;
    min-width: 0;
}

.products-category-select {
    flex: 4 1 0%;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
}

.products-col-name {
    min-width: 260px;
}

.categories-col-name {
    min-width: 220px;
}

@media (min-width: 640px) {
    .products-filters-row {
        width: auto;
        flex: 1 1 auto;
        max-width: 30rem;
    }

    .products-search-wrap {
        flex: 1 1 15rem;
    }

    .products-category-select {
        flex: 0 1 13rem;
        max-width: 15rem;
    }

    .products-col-name {
        min-width: 220px;
    }

    .categories-col-name {
        min-width: auto;
    }
}
</style>
