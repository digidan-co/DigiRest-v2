const db = require('../db');
const { calculateOrderCombos } = require('./combo-calculator');
const { filterActiveCampaigns, calculateOrderCampaignDiscount } = require('./campaign-calculator');
const { notifyIncomingOrderPush } = require('../services/pushService');

const STAFF_ORDER_ROOMS = ['admin', 'cajero', 'supervisor', 'chef', 'cocinero', 'mesero', 'waiter'];
const ALLOWED_DELIVERY_MODELS = new Set(['driver', 'restaurant', 'included', 'disabled']);

function normalizeDeliveryModel(value) {
    const clean = String(value || '').trim().toLowerCase();
    return ALLOWED_DELIVERY_MODELS.has(clean) ? clean : 'driver';
}

async function getRestaurantDeliveryModel() {
    try {
        const rows = await dbAllAsync(
            "SELECT key, value FROM config WHERE key IN ('dataRestaurant', 'restaurantData')"
        );
        let legacyVal = null;
        let primaryVal = null;
        for (const r of rows) {
            try {
                const parsed = JSON.parse(r.value);
                if (r.key === 'dataRestaurant') primaryVal = parsed?.deliveryFeeModel;
                if (r.key === 'restaurantData') legacyVal = parsed?.deliveryFeeModel;
            } catch (_) {}
        }
        return normalizeDeliveryModel(primaryVal || legacyVal || 'driver');
    } catch (_) {
        return 'driver';
    }
}

function sanitizeOrderForPublicTracker(orderObj) {
    return {
        id: orderObj.id,
        status: orderObj.status,
        type: orderObj.type,
        timestamp: orderObj.timestamp,
        displayDate: orderObj.displayDate || null,
        source: orderObj.type === 'Local' ? 'Local' : 'General',
    };
}

function dbAllAsync(sql, params = []) {
    return new Promise((resolve, reject) => {
        db.all(sql, params, (err, rows) => {
            if (err) reject(err);
            else resolve(rows || []);
        });
    });
}

function dbGetAsync(sql, params = []) {
    return new Promise((resolve, reject) => {
        db.get(sql, params, (err, row) => {
            if (err) reject(err);
            else resolve(row || null);
        });
    });
}

function dbRunAsync(sql, params = []) {
    return new Promise((resolve, reject) => {
        db.run(sql, params, function (err) {
            if (err) reject(err);
            else resolve(this);
        });
    });
}

/**
 * Generates sequential order IDs atomically (PG1, PL1, PG2, etc.).
 */
async function generateOrderId(type) {
    const isLocal = type === 'Local';
    const prefix = isLocal ? 'PL' : 'PG';
    const configKey = isLocal ? 'orderCounter_PL' : 'orderCounter_PG';

    const sql = `
        INSERT INTO config (key, value) VALUES (?, '{"count": 1}')
        ON CONFLICT(key) DO UPDATE SET value = json_set(
            value,
            '$.count',
            COALESCE(json_extract(value, '$.count'), 0) + 1
        )
        RETURNING value
    `;

    const row = await dbGetAsync(sql, [configKey]);
    if (!row || !row.value) {
        throw new Error('Failed to generate order ID');
    }
    const data = JSON.parse(row.value);
    const counter = data.count || 0;
    return `${prefix}${counter}`;
}

function normalizeToppingLookup(str) {
    return String(str || '')
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .trim()
        .toLowerCase();
}

/**
 * Parses a product's `toppings_config` JSON into structured mandatory & optional groups,
 * resolving extra prices from the topping config (`price`, `base_price`) or the `toppings` catalog.
 */
function parseProductToppingsConfig(rawConfig, toppingsCatalog = []) {
    let configs = [];
    if (typeof rawConfig === 'string') {
        try {
            configs = JSON.parse(rawConfig) || [];
        } catch (_) {
            configs = [];
        }
    } else if (Array.isArray(rawConfig)) {
        configs = rawConfig;
    }
    if (!Array.isArray(configs) || configs.length === 0) {
        return { mandatoryGroups: [], optionalGroups: [], allConfigItems: [] };
    }

    const catalogById = new Map();
    const catalogByName = new Map();
    for (const t of toppingsCatalog) {
        if (!t) continue;
        if (t.id !== undefined && t.id !== null) catalogById.set(String(t.id), t);
        if (t.name) catalogByName.set(normalizeToppingLookup(t.name), t);
    }

    const mandMap = new Map();
    const optMap = new Map();
    const allConfigItems = [];

    configs.forEach((item, idx) => {
        if (!item || typeof item !== 'object' || !item.name) return;
        const id = item.id !== undefined && item.id !== null ? String(item.id) : `top_${idx}`;
        const name = String(item.name).trim();
        if (!name) return;
        const groupName = String(item.group_name || 'Adiciones').trim() || 'Adiciones';
        const isRequired = item.is_required === true || item.is_required === 1 || item.is_required === '1';

        const dbTop = catalogById.get(id) || catalogByName.get(normalizeToppingLookup(name));
        if (dbTop && (dbTop.available === 0 || dbTop.available === false)) {
            return;
        }

        let extraPrice = Number(item.price) || 0;
        if (extraPrice <= 0 && Number(item.base_price) > 0) {
            extraPrice = Number(item.base_price) || 0;
        }
        if (extraPrice <= 0 && dbTop && Number(dbTop.price) > 0) {
            extraPrice = Number(dbTop.price) || 0;
        }
        extraPrice = Math.max(0, extraPrice);

        const parsedItem = {
            id: dbTop?.id ? String(dbTop.id) : id,
            name: dbTop?.name ? String(dbTop.name).trim() : name,
            group_name: groupName,
            is_required: isRequired,
            extra_price: extraPrice,
        };
        allConfigItems.push(parsedItem);

        const targetMap = isRequired ? mandMap : optMap;
        if (!targetMap.has(groupName)) {
            targetMap.set(groupName, { name: groupName, items: [] });
        }
        targetMap.get(groupName).items.push(parsedItem);
    });

    return {
        mandatoryGroups: Array.from(mandMap.values()),
        optionalGroups: Array.from(optMap.values()),
        allConfigItems,
    };
}

/**
 * Authoritatively recalculates prices for dishes, variants, promos, toppings,
 * combos, and delivery zone fees directly from SQLite.
 */
async function recalculatePublicOrderPricing(rawItems, rawDeliveryZone, orderType, rawDeliveryFee, options = {}) {
    const enforceMandatoryToppings = Boolean(options && options.enforceMandatoryToppings);
    const [products, toppings, combos, zones, deliveryModel] = await Promise.all([
        dbAllAsync('SELECT id, name, price, category, available, is_promo, promo_price, has_variants, variants_config, has_toppings, toppings_config FROM products'),
        dbAllAsync('SELECT id, name, group_name, price, available FROM toppings'),
        dbAllAsync('SELECT id, name, type, combo_price, discount_value FROM promotions_combos'),
        dbAllAsync('SELECT id, name, fee, min_order, available FROM delivery_zones'),
        getRestaurantDeliveryModel(),
    ]);

    const prodById = new Map();
    const prodByName = new Map();
    for (const p of products) {
        prodById.set(String(p.id), p);
        if (p.name) prodByName.set(normalizeToppingLookup(p.name), p);
    }

    const topById = new Map();
    const topByName = new Map();
    for (const t of toppings) {
        topById.set(String(t.id), t);
        if (t.name) topByName.set(normalizeToppingLookup(t.name), t);
    }

    const comboMap = new Map();
    for (const c of combos) {
        const cid = String(c.id);
        comboMap.set(cid, c);
        comboMap.set(cid.startsWith('combo_') ? cid.slice(6) : `combo_${cid}`, c);
        if (c.name) comboMap.set(String(c.name).trim().toLowerCase(), c);
    }

    const resolveProductUnitPrice = (prod, item) => {
        const baseRegular = Math.max(0, parseFloat(prod.price) || 0);
        const basePromo = prod.is_promo === 1 && parseFloat(prod.promo_price) > 0
            ? parseFloat(prod.promo_price)
            : baseRegular;

        const varId = item.variant_id || item.variantId || null;
        const varName = item.variant_name || item.variantName || (typeof item.variant === 'string' ? item.variant : item.variant?.name) || null;
        if (prod.has_variants === 1 && prod.variants_config && (varId || varName)) {
            try {
                const vars = JSON.parse(prod.variants_config);
                if (Array.isArray(vars)) {
                    const matched = vars.find(
                        (v) =>
                            (varId && String(v.id) === String(varId)) ||
                            (varName && v.name && String(v.name).trim().toLowerCase() === String(varName).trim().toLowerCase())
                    );
                    if (matched) {
                        const vPrice = Math.max(0, parseFloat(matched.price) || baseRegular);
                        if (prod.is_promo === 1 && parseFloat(matched.promo_price) > 0) {
                            return parseFloat(matched.promo_price);
                        }
                        return vPrice;
                    }
                }
            } catch (_) {}
        }
        return basePromo;
    };

    const sanitizedItems = (Array.isArray(rawItems) ? rawItems : []).map((rawItem) => {
        const item = { ...rawItem };
        const qty = Math.max(1, Math.min(200, parseInt(item.qty ?? item.quantity, 10) || 1));
        item.qty = qty;

        const rawProdId = String(item.productId || item.id || '').split('_')[0];
        const rawComboKey = item.combo_id || (String(item.id || '').startsWith('combo_') ? String(item.id) : null);
        const dbCombo = (rawComboKey && comboMap.get(String(rawComboKey))) ||
            (item.combo_name && comboMap.get(String(item.combo_name).trim().toLowerCase())) ||
            (item.is_combo && item.name && comboMap.get(String(item.name).trim().toLowerCase()));

        if (item.is_combo && dbCombo) {
            if (Array.isArray(item.toppings)) {
                item.toppings = item.toppings.map((top) => {
                    const topName = typeof top === 'string' ? top : top?.name;
                    const dbTop = (top?.id && topById.get(String(top.id))) ||
                        (topName && topByName.get(normalizeToppingLookup(topName)));
                    return {
                        id: dbTop?.id || top?.id || null,
                        name: dbTop?.name || topName || 'Adición',
                        price: dbTop ? Math.max(0, parseFloat(dbTop.price) || 0) : Math.max(0, parseFloat(top?.price) || 0),
                    };
                });
            }
            let realBase = 0;
            if (Array.isArray(item.combo_items) && item.combo_items.length > 0) {
                for (const sub of item.combo_items) {
                    const subQty = Math.max(1, parseInt(sub.qty ?? sub.quantity, 10) || 1);
                    const subProd = (sub.product_id && prodById.get(String(sub.product_id))) ||
                        (sub.id && prodById.get(String(sub.id))) ||
                        (sub.name && prodByName.get(normalizeToppingLookup(sub.name)));
                    if (subProd) {
                        realBase += resolveProductUnitPrice(subProd, sub) * subQty;
                    } else {
                        realBase += Math.max(0, parseFloat(sub.price) || 0) * subQty;
                    }
                }
            }
            const cPrice = Math.max(0, parseFloat(dbCombo.combo_price) || 0);
            const dVal = Math.max(0, parseFloat(dbCombo.discount_value) || 0);
            let finalComboUnit = cPrice;
            let unitDisc = 0;

            if (dbCombo.type === 'FIXED_PRICE' && cPrice > 0) {
                finalComboUnit = cPrice;
                unitDisc = realBase > cPrice ? realBase - cPrice : 0;
            } else if (dbCombo.type === 'PERCENT_DISCOUNT' && realBase > 0) {
                unitDisc = Math.round(realBase * (Math.min(100, dVal) / 100));
                finalComboUnit = Math.max(0, realBase - unitDisc);
            } else if (dbCombo.type === 'FIXED_DISCOUNT' && realBase > 0) {
                unitDisc = Math.min(realBase, dVal);
                finalComboUnit = Math.max(0, realBase - unitDisc);
            } else if (realBase > 0) {
                finalComboUnit = cPrice > 0 ? cPrice : realBase;
            }

            item.price = finalComboUnit;
            item.base_price = realBase > 0 ? realBase : finalComboUnit + unitDisc;
            item.discount_amount = unitDisc;
            return item;
        }

        if (item.combo_instance_id) {
            if (dbCombo) {
                item.combo_type = dbCombo.type;
                item.combo_price = Math.max(0, parseFloat(dbCombo.combo_price) || 0);
                item.discount_value = Math.max(0, parseFloat(dbCombo.discount_value) || 0);
                if (dbCombo.type !== 'FREE_PRODUCT') item.is_free = false;
            } else {
                delete item.combo_instance_id;
                item.is_free = false;
            }
        }

        const dbProd = prodById.get(String(item.productId || item.id || '')) ||
            prodById.get(rawProdId) ||
            (item.name && prodByName.get(normalizeToppingLookup(item.name)));

        if (Array.isArray(item.toppings) || (enforceMandatoryToppings && dbProd?.toppings_config)) {
            const rawTops = Array.isArray(item.toppings) ? item.toppings : [];
            const topCfg = dbProd?.toppings_config
                ? parseProductToppingsConfig(dbProd.toppings_config, toppings)
                : { mandatoryGroups: [], optionalGroups: [], allConfigItems: [] };

            const mandGroups = topCfg.mandatoryGroups;
            const satisfiedGroups = new Set();
            const mandByNormName = new Map();
            const mandById = new Map();
            for (const grp of mandGroups) {
                for (const opt of grp.items) {
                    const nKey = normalizeToppingLookup(opt.name);
                    if (!mandByNormName.has(nKey)) mandByNormName.set(nKey, []);
                    mandByNormName.get(nKey).push(opt);
                    mandById.set(String(opt.id), opt);
                }
            }
            const optByNormName = new Map();
            const optById = new Map();
            for (const grp of topCfg.optionalGroups) {
                for (const opt of grp.items) {
                    optByNormName.set(normalizeToppingLookup(opt.name), opt);
                    optById.set(String(opt.id), opt);
                }
            }

            const resolvedTops = rawTops.map((top) => {
                const topName = typeof top === 'string' ? top.trim() : String(top?.name || '').trim();
                const topId = typeof top === 'object' && top?.id ? String(top.id) : null;
                const reqGroup = typeof top === 'object' && top?.group_name ? normalizeToppingLookup(top.group_name) : '';
                const normName = normalizeToppingLookup(topName);
                const dbTop = (topId && topById.get(topId)) || (normName && topByName.get(normName));

                // When enforcing mandatory toppings (AI CRM orders), treat the first selection
                // matching each mandatory group as included ($0). Subsequent selections or
                // optional toppings are charged at their extra price.
                if (enforceMandatoryToppings && mandGroups.length > 0) {
                    const mandCandidates = [
                        ...(topId && mandById.has(topId) ? [mandById.get(topId)] : []),
                        ...(mandByNormName.get(normName) || []),
                    ];
                    const unmatchedMand = mandCandidates.find((cand) => {
                        if (satisfiedGroups.has(cand.group_name)) return false;
                        if (reqGroup && normalizeToppingLookup(cand.group_name) !== reqGroup) return false;
                        return true;
                    });
                    if (unmatchedMand) {
                        satisfiedGroups.add(unmatchedMand.group_name);
                        return {
                            id: unmatchedMand.id,
                            name: unmatchedMand.name,
                            group_name: unmatchedMand.group_name,
                            price: 0,
                            is_required: true,
                        };
                    }

                    const optMatch = (topId && optById.get(topId)) || optByNormName.get(normName);
                    const mandExtraMatch = mandCandidates[0];
                    if (optMatch) {
                        return {
                            id: optMatch.id,
                            name: optMatch.name,
                            group_name: optMatch.group_name,
                            price: optMatch.extra_price,
                            is_required: false,
                        };
                    }
                    if (mandExtraMatch) {
                        return {
                            id: mandExtraMatch.id,
                            name: mandExtraMatch.name,
                            group_name: mandExtraMatch.group_name,
                            price: mandExtraMatch.extra_price,
                            is_required: false,
                        };
                    }
                }

                // Default / web storefront path: honor explicit `is_required: true` with $0 price
                const explicitRequired = typeof top === 'object' && (top?.is_required === true || top?.is_required === 1 || top?.is_required === '1');
                if (explicitRequired && dbProd?.toppings_config) {
                    const mandCandidates = [
                        ...(topId && mandById.has(topId) ? [mandById.get(topId)] : []),
                        ...(mandByNormName.get(normName) || []),
                    ];
                    const validMand = mandCandidates.find((cand) => !satisfiedGroups.has(cand.group_name));
                    if (validMand) {
                        satisfiedGroups.add(validMand.group_name);
                        return {
                            id: validMand.id,
                            name: validMand.name,
                            group_name: validMand.group_name,
                            price: 0,
                            is_required: true,
                        };
                    }
                }

                return {
                    id: dbTop?.id || topId || null,
                    name: dbTop?.name || topName || 'Adición',
                    group_name: dbTop?.group_name || (typeof top === 'object' ? top?.group_name : undefined),
                    price: dbTop ? Math.max(0, parseFloat(dbTop.price) || 0) : Math.max(0, parseFloat(top?.price) || 0),
                };
            });

            item.toppings = resolvedTops;
            if (enforceMandatoryToppings) {
                const missingGroups = mandGroups.filter((g) => !satisfiedGroups.has(g.name));
                item._missingMandatoryGroups = missingGroups.map((g) => ({
                    name: g.name,
                    options: g.items.map((o) => o.name),
                }));
                item.toppings_text = resolvedTops
                    .map((t) => (t.price > 0 ? `${t.name} (+$${Math.round(t.price).toLocaleString('es-CO')})` : t.name))
                    .join(', ');
            }
        }

        if (dbProd) {
            item.id = dbProd.id;
            item.productId = dbProd.id;
            item.name = dbProd.name;
            item.category = dbProd.category;
            item.price = resolveProductUnitPrice(dbProd, item);
            item._matchedDbProduct = true;
            item._available = dbProd.available === 1;
        } else {
            item.price = Math.max(0, parseFloat(item.price) || 0);
            item._matchedDbProduct = false;
        }

        return item;
    });

    let verifiedDeliveryFee = 0;
    let matchedZoneObj = null;
    if (deliveryModel !== 'included' && deliveryModel !== 'disabled' && (orderType === 'Domicilio' || rawDeliveryZone)) {
        const cleanZone = String(rawDeliveryZone || '').trim().toLowerCase();
        const matchedZone = cleanZone
            ? zones.find((z) => String(z.id).toLowerCase() === cleanZone || String(z.name || '').trim().toLowerCase() === cleanZone)
            : null;
        if (matchedZone) {
            verifiedDeliveryFee = Math.max(0, parseFloat(matchedZone.fee) || 0);
            matchedZoneObj = matchedZone;
        } else {
            verifiedDeliveryFee = Math.max(0, parseFloat(rawDeliveryFee) || 0);
        }
    }

    const comboCalc = calculateOrderCombos(sanitizedItems);
    return {
        sanitizedItems,
        comboCalc,
        verifiedDeliveryFee,
        matchedZone: matchedZoneObj,
        prodById,
        deliveryModel,
    };
}

/**
 * Upserts a customer record in the CRM `customers` table upon order creation.
 */
async function upsertCustomerFromOrder({ client, phone, address, delivery_zone, total }) {
    let cleanPhone = phone ? String(phone).replace(/\D/g, '') : '';
    if (cleanPhone.startsWith('57') && cleanPhone.length === 12) {
        cleanPhone = cleanPhone.slice(2);
    }
    const isPlaceholderPhone = db.isPlaceholderCustomerPhone
        ? db.isPlaceholderCustomerPhone(cleanPhone)
        : (cleanPhone.length < 7 || ['3000000000', '573000000000', '0000000000'].includes(cleanPhone));
    if (isPlaceholderPhone) return;

    const custName = client && client.trim().length > 0 ? client.trim() : 'Cliente';
    const custAddr = address && address !== 'N/A' ? address.trim() : '';
    const custZone = delivery_zone ? delivery_zone.trim() : '';

    await dbRunAsync(
        `INSERT INTO customers (phone, name, address, delivery_zone, total_orders, total_spent, last_order_at, updated_at)
         VALUES (?, ?, ?, ?, 1, ?, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
         ON CONFLICT(phone) DO UPDATE SET
             name = CASE
                 WHEN customers.name IS NOT NULL AND customers.name != '' AND LOWER(customers.name) NOT IN ('cliente', 'cliente final')
                 THEN customers.name
                 WHEN excluded.name IS NOT NULL AND excluded.name != '' AND LOWER(excluded.name) NOT IN ('cliente', 'cliente final')
                 THEN excluded.name
                 ELSE customers.name
             END,
             address = CASE WHEN excluded.address != '' AND excluded.address != 'N/A' THEN excluded.address ELSE customers.address END,
             delivery_zone = CASE WHEN excluded.delivery_zone != '' THEN excluded.delivery_zone ELSE customers.delivery_zone END,
             total_orders = customers.total_orders + 1,
             total_spent = customers.total_spent + excluded.total_spent,
             last_order_at = CURRENT_TIMESTAMP,
             updated_at = CURRENT_TIMESTAMP`,
        [cleanPhone, custName, custAddr, custZone, Number(total) || 0]
    );
}

/**
 * Creates a real DigiRest order from the WhatsApp AI CRM assistant.
 * Always inserts with status = 'Pendiente' so Caja/Admin verifies payments & details.
 */
function resolveOrderType(rawType) {
    const clean = String(rawType || '').trim().toLowerCase();
    if (['recoger', 'para recoger', 'para llevar', 'llevar', 'pickup'].includes(clean)) {
        return 'Recoger';
    }
    if (clean === 'local') return 'Local';
    return 'Domicilio';
}

async function createOrderFromCrm({
    client,
    phone,
    address = '',
    deliveryZone = '',
    type = 'Domicilio',
    payment = 'Efectivo',
    notes = '',
    items = [],
    couponCode = '',
    proofPath = null,
    io = null,
}) {
    const cleanType = resolveOrderType(type);
    const deliveryModel = await getRestaurantDeliveryModel();
    if (cleanType === 'Domicilio' && deliveryModel === 'disabled') {
        throw new Error('Los pedidos a domicilio están deshabilitados actualmente. Solo atendemos Para Recoger o Local.');
    }
    const campaignChannel = cleanType === 'Recoger' ? 'Para Llevar' : cleanType;
    const cleanClient = String(client || '').trim();
    const cleanPhone = String(phone || '').replace(/\D/g, '').trim();
    const cleanAddress = cleanType === 'Recoger' ? 'Recoge en tienda' : String(address || '').trim();
    const rawPay = String(payment || '').trim();
    const cleanPayment = /^mixto|pago mixto$/i.test(rawPay)
        ? 'Mixto'
        : (['Efectivo', 'Transferencia', 'Datáfono', 'Datafono', 'Nequi', 'Daviplata', 'Mixto'].includes(rawPay) ? rawPay : 'Efectivo');

    if (!cleanClient) {
        throw new Error('Falta el nombre completo del cliente para registrar el pedido.');
    }
    if (cleanType === 'Domicilio' && (!cleanAddress || cleanAddress.length < 4)) {
        throw new Error('Falta la dirección de entrega para el domicilio.');
    }
    if (!Array.isArray(items) || items.length === 0) {
        throw new Error('Debes indicar al menos un plato válido del menú.');
    }

    const pricing = await recalculatePublicOrderPricing(items, deliveryZone, cleanType, 0, {
        enforceMandatoryToppings: true,
    });

    const unmatched = pricing.sanitizedItems.filter((it) => !it._matchedDbProduct);
    if (unmatched.length > 0) {
        throw new Error(`No encontré en el menú: ${unmatched.map((u) => u.name || u.id).join(', ')}. Verifica el nombre exacto del plato.`);
    }
    const unavailable = pricing.sanitizedItems.filter((it) => it._available === false);
    if (unavailable.length > 0) {
        throw new Error(`Los siguientes platos están agotados hoy: ${unavailable.map((u) => u.name).join(', ')}.`);
    }

    const itemsMissingMandatory = pricing.sanitizedItems.filter(
        (it) => Array.isArray(it._missingMandatoryGroups) && it._missingMandatoryGroups.length > 0
    );
    if (itemsMissingMandatory.length > 0) {
        const details = itemsMissingMandatory
            .map((it) => {
                const grpText = it._missingMandatoryGroups
                    .map((g) => `"${g.name}" (opciones: ${g.options.join(', ')})`)
                    .join('; ');
                return `${it.name}: falta elegir 1 opción obligatoria de ${grpText}`;
            })
            .join(' | ');
        throw new Error(`Faltan toppings obligatorios antes de registrar el pedido. Pregunta al cliente y vuelve a confirmar: ${details}.`);
    }

    if (cleanType === 'Domicilio' && deliveryModel !== 'included' && deliveryZone && !pricing.matchedZone) {
        throw new Error(`La zona de domicilio "${deliveryZone}" no coincide con las zonas activas.`);
    }

    // Strip internal matching flags before saving JSON
    const persistedItems = pricing.sanitizedItems.map(({ _matchedDbProduct, _available, _missingMandatoryGroups, ...rest }) => rest);

    let delivery_fee = (cleanType === 'Domicilio' && deliveryModel === 'included') ? 0 : pricing.verifiedDeliveryFee;
    const finalZoneName = (cleanType === 'Domicilio' && deliveryModel === 'included')
        ? null
        : (pricing.matchedZone ? pricing.matchedZone.name : (deliveryZone || null));
    let discount = pricing.comboCalc.totalComboDiscount;
    let discount_reason = pricing.comboCalc.discountReason || '';

    const allDbCampaigns = await dbAllAsync('SELECT * FROM discount_campaigns WHERE active = 1');
    const activeCampaigns = filterActiveCampaigns(allDbCampaigns, campaignChannel);
    const campaignCalc = calculateOrderCampaignDiscount(persistedItems, campaignChannel, activeCampaigns, pricing.prodById);
    if (campaignCalc.totalDiscount > 0) {
        discount += campaignCalc.totalDiscount;
        const campReason = `Campaña: ${campaignCalc.campaignReason}`;
        discount_reason = discount_reason ? `${discount_reason} (${campReason})` : campReason;
    }

    let finalOrderTotal = Math.max(0, pricing.comboCalc.netItemsTotal - campaignCalc.totalDiscount + delivery_fee);

    let appliedCouponId = null;
    const cleanCoupon = String(couponCode || '').trim().toUpperCase();
    if (cleanCoupon) {
        const couponRow = await dbGetAsync('SELECT * FROM coupons WHERE code = ?', [cleanCoupon]);
        if (couponRow && couponRow.active) {
            let channels = ['Local', 'Domicilio', 'Para Llevar'];
            try { channels = JSON.parse(couponRow.channels || '[]'); } catch (_) {}
            const channelMatch = channels.length === 0 || channels.includes(cleanType) || channels.includes(campaignChannel);
            const validUntil = couponRow.valid_until ? new Date(couponRow.valid_until) : null;
            const notExpired = !validUntil || Number.isNaN(validUntil.getTime()) || new Date() <= validUntil;
            const underLimit = couponRow.max_uses === 0 || couponRow.used_count < couponRow.max_uses;
            const subtotalBase = pricing.comboCalc.netItemsTotal || finalOrderTotal;
            const meetsMin = couponRow.min_order_total === 0 || subtotalBase >= couponRow.min_order_total;

            if (channelMatch && notExpired && underLimit && meetsMin) {
                const couponDisc = couponRow.discount_type === 'PERCENT'
                    ? Math.round((subtotalBase * couponRow.discount_value) / 100)
                    : Math.min(subtotalBase, couponRow.discount_value);
                if (couponDisc > 0) {
                    discount += couponDisc;
                    finalOrderTotal = Math.max(0, finalOrderTotal - couponDisc);
                    const couponReason = `Cupón: ${couponRow.code}`;
                    discount_reason = discount_reason ? `${discount_reason} (${couponReason})` : couponReason;
                    appliedCouponId = couponRow.id;
                }
            }
        }
    }

    // Deduplication guard: prevent duplicate AI orders within 3 minutes for the same customer, items, and total
    const buildItemSig = (list) =>
        (Array.isArray(list) ? list : [])
            .map((i) => {
                const topSig = (Array.isArray(i.toppings) ? i.toppings : [])
                    .map((t) => `${t.is_required ? 'R' : 'O'}:${normalizeToppingLookup(t.name)}`)
                    .sort()
                    .join(',');
                return `${i.id}:${i.qty}:${i.variant_name || ''}:${topSig}`;
            })
            .sort()
            .join('|');
    const formatReturnedItems = (list) =>
        list.map((i) => ({
            name: i.name,
            qty: i.qty,
            price: i.price,
            toppings: Array.isArray(i.toppings)
                ? i.toppings.map((t) => ({ name: t.name, group: t.group_name, included: Boolean(t.is_required), extraPrice: t.price }))
                : [],
        }));

    const itemSignature = buildItemSig(persistedItems);
    const recentCandidates = await dbAllAsync(
        `SELECT id, status, total, delivery_fee, proof, items
         FROM orders
         WHERE waiterName = 'WhatsApp IA'
           AND timestamp >= datetime('now', '-3 minutes')
           AND total = ?
           AND (phone = ? OR LOWER(client) = LOWER(?))
         ORDER BY timestamp DESC
         LIMIT 5`,
        [finalOrderTotal, cleanPhone || '', cleanClient]
    );
    for (const prev of recentCandidates) {
        try {
            const prevItems = JSON.parse(prev.items || '[]');
            if (buildItemSig(prevItems) === itemSignature) {
                return {
                    alreadyExists: true,
                    orderId: prev.id,
                    status: prev.status,
                    type: cleanType,
                    total: prev.total,
                    deliveryFee: prev.delivery_fee || delivery_fee,
                    discount,
                    hasProof: Boolean(prev.proof),
                    items: formatReturnedItems(persistedItems),
                };
            }
        } catch (_) {}
    }

    const newId = await generateOrderId(cleanType);
    const finalNotes = String(notes || '').trim() || 'Pedido asistido con IA. 😊';

    await dbRunAsync(
        `INSERT INTO orders (id, client, phone, address, notes, type, payment, status, total, tip, discount, discount_reason, items, waiterId, waiterName, tableNum, proof, delivery_zone, delivery_fee)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'Pendiente', ?, 0, ?, ?, ?, NULL, 'WhatsApp IA', NULL, ?, ?, ?)`,
        [
            newId,
            cleanClient,
            cleanPhone || null,
            cleanAddress,
            finalNotes,
            cleanType,
            cleanPayment,
            finalOrderTotal,
            discount,
            discount_reason,
            JSON.stringify(persistedItems),
            proofPath || null,
            finalZoneName,
            delivery_fee,
        ]
    );

    if (appliedCouponId) {
        await dbRunAsync('UPDATE coupons SET used_count = used_count + 1 WHERE id = ?', [appliedCouponId]);
    }

    await upsertCustomerFromOrder({
        client: cleanClient,
        phone: cleanPhone,
        address: cleanAddress,
        delivery_zone: finalZoneName,
        total: finalOrderTotal,
    });

    const nowIso = new Date().toISOString();
    const displayDate = new Date().toLocaleString('es-CO', { timeZone: 'America/Bogota' });
    const newOrder = {
        id: newId,
        client: cleanClient,
        phone: cleanPhone,
        address: cleanAddress,
        notes: finalNotes,
        type: cleanType,
        payment: cleanPayment,
        status: 'Pendiente',
        total: finalOrderTotal,
        tip: 0,
        discount,
        discount_reason,
        items: persistedItems,
        waiterId: null,
        waiterName: 'WhatsApp IA',
        table: null,
        tableNum: null,
        proof: proofPath || null,
        delivery_zone: finalZoneName,
        delivery_fee,
        timestamp: nowIso,
        displayDate,
        source: 'General',
    };

    if (io) {
        const targetRooms = [...STAFF_ORDER_ROOMS];
        if (cleanType === 'Domicilio') {
            targetRooms.push('delivery', 'repartidor');
        }
        console.log(`📣 [AI-CRM Order] Emitiendo new_order #${newId} -> [${targetRooms.join(', ')}]`);
        io.to(targetRooms).emit('new_order', newOrder);
        io.to('tracker').emit('new_order', sanitizeOrderForPublicTracker(newOrder));
    }

    notifyIncomingOrderPush(newOrder).catch(() => {});

    return {
        orderId: newId,
        status: 'Pendiente',
        type: cleanType,
        total: finalOrderTotal,
        deliveryFee: delivery_fee,
        discount,
        hasProof: Boolean(proofPath),
        items: formatReturnedItems(persistedItems),
    };
}

module.exports = {
    STAFF_ORDER_ROOMS,
    normalizeDeliveryModel,
    normalizeToppingLookup,
    parseProductToppingsConfig,
    getRestaurantDeliveryModel,
    sanitizeOrderForPublicTracker,
    generateOrderId,
    recalculatePublicOrderPricing,
    upsertCustomerFromOrder,
    createOrderFromCrm,
};
