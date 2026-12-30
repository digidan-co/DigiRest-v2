const sqlite3 = require('sqlite3');
const path = require('path');
const fs = require('fs');

// Ensure data directory exists (supports DATA_DIR override for isolated tests)
const dataDir = process.env.DATA_DIR
    ? path.resolve(process.env.DATA_DIR)
    : path.resolve(__dirname, 'data');
if (!fs.existsSync(dataDir)) {
    fs.mkdirSync(dataDir, { recursive: true });
}

const dbPath = path.join(dataDir, 'pos.sqlite');
const templateDbPath = path.resolve(__dirname, 'default_template.sqlite');

// Si la base de datos no existe (por ejemplo al montar un volumen nuevo y vacío en Dokploy),
// inicializamos automáticamente copiando la plantilla limpia con el usuario digidanMasterAdmin
if (!fs.existsSync(dbPath) && fs.existsSync(templateDbPath)) {
    try {
        console.log('📦 Inicializando pos.sqlite desde plantilla inicial en volumen montado...');
        fs.copyFileSync(templateDbPath, dbPath);
    } catch (e) {
        console.warn('⚠️ No se pudo copiar la plantilla de BD:', e.message);
    }
}

const db = new sqlite3.Database(dbPath, (err) => {
    if (err) {
        console.error('Error connecting to database:', err.message);
    } else {
        // ⚠️ CRITICAL: SQLite does NOT enforce foreign keys by default.
        // This PRAGMA must be enabled per-connection for ON DELETE CASCADE to work.
        db.run('PRAGMA foreign_keys = ON', (pragmaErr) => {
            if (pragmaErr) console.error('Failed to enable foreign keys:', pragmaErr.message);

            // Enable WAL mode for better concurrency (allows simultaneous reads during writes)
            db.run('PRAGMA journal_mode = WAL', (walErr) => {
                if (walErr) console.error('Failed to set WAL mode:', walErr.message);
            });

            // Wait up to 5 seconds before failing on a locked database (instead of failing immediately)
            db.run('PRAGMA busy_timeout = 5000', (timeoutErr) => {
                if (timeoutErr) console.error('Failed to set busy_timeout:', timeoutErr.message);
            });

            // Performance & memory optimizations tuned for 256MB multi-tenant VPS containers
            db.run('PRAGMA synchronous = NORMAL');
            db.run('PRAGMA cache_size = -8000'); // 8MB SQLite page cache (prevents OOM on 256MB cgroups)
            db.run('PRAGMA temp_store = MEMORY');
            db.run('PRAGMA mmap_size = 0'); // Disable 256MB mmap to keep container RSS predictable
            db.run('PRAGMA wal_autocheckpoint = 1000');
            db.run('PRAGMA journal_size_limit = 6144000'); // Cap WAL file at ~6MB on disk

            // Init schema after enabling FK enforcement
            initSchema();
        });
    }
});

function initSchema() {
    const schema = `
    CREATE TABLE IF NOT EXISTS users (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        username TEXT,
        code TEXT NOT NULL,
        role TEXT NOT NULL,
        work_schedule TEXT,
        allowed_finance_accounts TEXT,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS categories (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        icon TEXT,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS products (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        desc TEXT,
        price REAL NOT NULL,
        category TEXT NOT NULL,
        available INTEGER DEFAULT 1,
        img TEXT,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS orders (
        id TEXT PRIMARY KEY,
        client TEXT,
        phone TEXT,
        address TEXT,
        notes TEXT,
        type TEXT NOT NULL,
        payment TEXT,
        status TEXT DEFAULT 'Pendiente',
        total REAL DEFAULT 0,
        tip REAL DEFAULT 0,
        discount REAL DEFAULT 0,
        discount_reason TEXT,
        items JSON,
        waiterId TEXT,
        waiterName TEXT,
        tableNum TEXT,
        chefName TEXT,
        deliveryDriverId TEXT,
        deliveryDriverName TEXT,
        timestamp DATETIME DEFAULT CURRENT_TIMESTAMP,
        proof TEXT,
        cancel_reason TEXT,
        displayDate TEXT,
        delivery_zone TEXT,
        delivery_fee REAL DEFAULT 0,
        account_id INTEGER,
        cash_amount REAL DEFAULT 0,
        transfer_amount REAL DEFAULT 0,
        cash_account_id INTEGER,
        transfer_account_id INTEGER,
        payment_details TEXT,
        legal_hold INTEGER DEFAULT 0
    );

    CREATE TABLE IF NOT EXISTS config (
        key TEXT PRIMARY KEY,
        value JSON
    );

    CREATE TABLE IF NOT EXISTS audit_logs (
        id TEXT PRIMARY KEY,
        event_type TEXT NOT NULL,
        user_id TEXT,
        ip_address TEXT,
        details JSON,
        timestamp DATETIME DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS token_blacklist (
        token TEXT PRIMARY KEY,
        user_id TEXT,
        revoked_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        expires_at DATETIME NOT NULL
    );

    CREATE TABLE IF NOT EXISTS active_sessions (
        user_id TEXT PRIMARY KEY,
        token TEXT NOT NULL,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS order_notes (
        id_note TEXT PRIMARY KEY,
        id_waiter TEXT,
        id_order TEXT NOT NULL,
        note TEXT NOT NULL,
        solved INTEGER DEFAULT 0,
        id_user_solved TEXT,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY(id_order) REFERENCES orders(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS notes_log (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        order_id TEXT,
        note TEXT,
        waiter_name TEXT,
        created_by TEXT,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        resolved INTEGER DEFAULT 0
    );

    CREATE TABLE IF NOT EXISTS tasks (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        description TEXT NOT NULL,
        due_date TEXT, 
        status TEXT DEFAULT 'pending', 
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS reservations (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        client_name TEXT NOT NULL,
        phone TEXT,
        table_num TEXT,
        pax INTEGER,
        observation TEXT,
        reservation_date TEXT, 
        status TEXT DEFAULT 'confirmed',
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS gastos_dia (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        destino TEXT NOT NULL CHECK (destino IN ('Compra de Insumos', 'Pago Nómina', 'Servicio Público', 'Compra de Inmueble', 'Mantenimiento', 'Imprevisto', 'Otro')),
        descripcion TEXT,
        valor REAL NOT NULL,
        anotaciones TEXT,
        timestamp DATETIME DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS cierre_cajas (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        fecha TEXT NOT NULL,
        hora TEXT NOT NULL,
        cantidad_pedidos INTEGER DEFAULT 0,
        cantidad_platos INTEGER DEFAULT 0,
        total_anulados REAL DEFAULT 0,
        total_propinas REAL DEFAULT 0,
        total_descuentos REAL DEFAULT 0,
        ingreso_efectivo REAL DEFAULT 0,
        ingreso_transferencia REAL DEFAULT 0,
        total_general REAL DEFAULT 0,
        usuario TEXT NOT NULL,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );

    -- =============================================
    -- INVENTARIO DE ALIMENTOS / INSUMOS Y RECETAS
    -- =============================================
    CREATE TABLE IF NOT EXISTS supplies (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        unit TEXT NOT NULL,
        current_stock REAL DEFAULT 0,
        min_stock REAL DEFAULT 0,
        cost_per_unit REAL DEFAULT 0,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS recipes (
        id TEXT PRIMARY KEY,
        product_id TEXT NOT NULL,
        variant_id TEXT,
        variant_name TEXT,
        name TEXT NOT NULL,
        yield INTEGER DEFAULT 1,
        instructions TEXT,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY(product_id) REFERENCES products(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS recipe_items (
        id TEXT PRIMARY KEY,
        recipe_id TEXT NOT NULL,
        supply_id TEXT NOT NULL,
        quantity REAL NOT NULL,
        unit TEXT,
        FOREIGN KEY(recipe_id) REFERENCES recipes(id) ON DELETE CASCADE,
        FOREIGN KEY(supply_id) REFERENCES supplies(id) ON DELETE RESTRICT
    );

    CREATE TABLE IF NOT EXISTS inventory_movements (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        supply_id TEXT NOT NULL,
        supply_name TEXT,
        type TEXT NOT NULL,
        quantity REAL NOT NULL,
        stock_after REAL,
        order_id TEXT,
        notes TEXT,
        user_name TEXT,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );

    -- =============================================
    -- TOPPINGS Y ADICIONES PARA PLATOS
    -- =============================================
    CREATE TABLE IF NOT EXISTS toppings (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        group_name TEXT NOT NULL,
        price REAL DEFAULT 0,
        available INTEGER DEFAULT 1,
        inventory_mode TEXT DEFAULT 'direct',
        stock REAL DEFAULT 0,
        min_stock REAL DEFAULT 5,
        supply_id TEXT,
        supply_quantity REAL DEFAULT 1,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );

    -- =============================================
    -- FLUJO DE CAJA (MOVIMIENTOS MANUALES Y REGISTROS)
    -- =============================================
    CREATE TABLE IF NOT EXISTS cash_movements (
        id TEXT PRIMARY KEY,
        type TEXT NOT NULL,           -- 'INCOME' (Ingreso/Entrada) o 'EXPENSE' (Egreso/Salida)
        concept TEXT NOT NULL,
        category_id INTEGER,
        category_name TEXT,
        account_id INTEGER,
        account_name TEXT,
        payment_method TEXT NOT NULL, -- 'Efectivo', 'Transferencia', 'Datáfono', 'Otro'
        amount REAL NOT NULL,
        notes TEXT,
        user_name TEXT,
        payable_id INTEGER,
        receivable_id INTEGER,
        timestamp DATETIME DEFAULT CURRENT_TIMESTAMP
    );

    -- =============================================
    -- CUENTAS / FONDOS (CAJA, BANCOS, DATÁFONO)
    -- =============================================
    CREATE TABLE IF NOT EXISTS finance_accounts (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL,
        type TEXT NOT NULL DEFAULT 'Efectivo', -- 'Efectivo', 'Transferencia', 'Datáfono', 'Otro'
        account_number TEXT,
        bank_name TEXT,
        initial_balance REAL DEFAULT 0,
        current_balance REAL DEFAULT 0,
        is_active INTEGER DEFAULT 1,
        description TEXT,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );

    -- =============================================
    -- CATEGORÍAS DE FLUJO DE CAJA
    -- =============================================
    CREATE TABLE IF NOT EXISTS finance_categories (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL,
        type TEXT NOT NULL CHECK (type IN ('INCOME', 'EXPENSE')),
        description TEXT,
        is_default INTEGER DEFAULT 0,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );

    -- =============================================
    -- CUENTAS POR PAGAR (CxP)
    -- =============================================
    CREATE TABLE IF NOT EXISTS finance_payables (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        supplier_name TEXT NOT NULL,
        concept TEXT NOT NULL,
        invoice_number TEXT,
        original_amount REAL NOT NULL,
        balance_pending REAL NOT NULL,
        due_date DATE NOT NULL,
        status TEXT DEFAULT 'Pendiente' CHECK (status IN ('Pendiente', 'Pagado', 'Vencido', 'Anulado')),
        category_id INTEGER,
        notes TEXT,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );

    -- =============================================
    -- CUENTAS POR COBRAR (CxC)
    -- =============================================
    CREATE TABLE IF NOT EXISTS finance_receivables (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        client_name TEXT NOT NULL,
        concept TEXT NOT NULL,
        invoice_number TEXT,
        original_amount REAL NOT NULL,
        balance_pending REAL NOT NULL,
        due_date DATE NOT NULL,
        status TEXT DEFAULT 'Pendiente' CHECK (status IN ('Pendiente', 'Cobrado', 'Vencido', 'Anulado')),
        category_id INTEGER,
        notes TEXT,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );

    -- =============================================
    -- PAGOS / ABONOS DE CxP Y CxC
    -- =============================================
    CREATE TABLE IF NOT EXISTS finance_payments (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        payable_id INTEGER,
        receivable_id INTEGER,
        type TEXT NOT NULL CHECK (type IN ('PAYABLE', 'RECEIVABLE')),
        amount REAL NOT NULL,
        account_id INTEGER,
        account_name TEXT,
        payment_method TEXT,
        notes TEXT,
        user_name TEXT,
        timestamp DATETIME DEFAULT CURRENT_TIMESTAMP
    );

    -- =============================================
    -- ZONAS Y TARIFAS DE DOMICILIO
    -- =============================================
    CREATE TABLE IF NOT EXISTS delivery_zones (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        fee REAL NOT NULL DEFAULT 0,
        estimated_time TEXT,
        available INTEGER DEFAULT 1,
        min_order REAL DEFAULT 0,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );

    -- =============================================
    -- MINI CRM: CLIENTES (CUSTOMERS)
    -- =============================================
    CREATE TABLE IF NOT EXISTS customers (
        phone TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        address TEXT,
        delivery_zone TEXT,
        notes TEXT,
        total_orders INTEGER DEFAULT 0,
        total_spent REAL DEFAULT 0,
        last_order_at DATETIME,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );

    -- =============================================
    -- SOLICITUDES DE AUTORIZACIÓN (ANULACIÓN Y EDICIÓN)
    -- =============================================
    CREATE TABLE IF NOT EXISTS order_authorizations (
        id TEXT PRIMARY KEY,
        order_id TEXT NOT NULL,
        type TEXT NOT NULL,
        reason TEXT,
        status TEXT NOT NULL DEFAULT 'pending',
        requested_by_id TEXT,
        requested_by_name TEXT,
        resolved_by_id TEXT,
        resolved_by_name TEXT,
        resolved_note TEXT,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        resolved_at DATETIME
    );

    -- =============================================
    -- PROMOCIONES Y COMBOS PREESTABLECIDOS
    -- =============================================
    CREATE TABLE IF NOT EXISTS promotions_combos (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        description TEXT,
        category TEXT DEFAULT 'Combos',
        img TEXT,
        type TEXT NOT NULL,
        combo_price REAL DEFAULT 0,
        discount_value REAL DEFAULT 0,
        items_config TEXT NOT NULL,
        available INTEGER DEFAULT 1,
        days_of_week TEXT DEFAULT '["1","2","3","4","5","6","7"]',
        start_time TEXT,
        end_time TEXT,
        channels TEXT DEFAULT '["Local","Domicilio","Para Llevar"]',
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );

    -- =============================================
    -- CUPONES DE DESCUENTO
    -- =============================================
    CREATE TABLE IF NOT EXISTS coupons (
        id TEXT PRIMARY KEY,
        code TEXT NOT NULL UNIQUE,
        description TEXT,
        discount_type TEXT NOT NULL DEFAULT 'PERCENT', -- 'PERCENT' o 'FIXED'
        discount_value REAL NOT NULL DEFAULT 0,
        min_order_total REAL DEFAULT 0,
        max_uses INTEGER DEFAULT 0, -- 0 = ilimitado
        used_count INTEGER DEFAULT 0,
        valid_until DATETIME,
        channels TEXT DEFAULT '["Local","Domicilio","Para Llevar"]',
        active INTEGER DEFAULT 1,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );

    -- =============================================
    -- CAMPAÑAS DE DESCUENTO
    -- =============================================
    CREATE TABLE IF NOT EXISTS discount_campaigns (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        description TEXT,
        discount_percent REAL NOT NULL DEFAULT 0,
        scope TEXT NOT NULL DEFAULT 'ALL', -- 'ALL', 'CATEGORY', 'SELECTED_PRODUCTS'
        category_id TEXT,
        category_name TEXT,
        product_ids TEXT DEFAULT '[]',
        start_date DATE,
        end_date DATE,
        start_time TEXT,
        end_time TEXT,
        days_of_week TEXT DEFAULT '["1","2","3","4","5","6","7"]',
        channels TEXT DEFAULT '["Local","Domicilio","Para Llevar"]',
        active INTEGER DEFAULT 1,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );

    -- =============================================
    -- CRM WHATSAPP OFICIAL (META CLOUD API) + IA
    -- =============================================
    CREATE TABLE IF NOT EXISTS crm_whatsapp_config (
        id TEXT PRIMARY KEY DEFAULT 'default',
        provider_mode TEXT DEFAULT 'direct',
        phone_number_id TEXT,
        waba_id TEXT,
        display_phone TEXT,
        verified_name TEXT,
        quality_rating TEXT,
        verify_token TEXT,
        access_token_enc TEXT,
        app_secret_enc TEXT,
        meta_app_id TEXT,
        embedded_config_id TEXT,
        ai_enabled INTEGER DEFAULT 0,
        ai_provider TEXT DEFAULT 'gemini',
        ai_model TEXT DEFAULT 'gemini-3.5-flash-lite',
        ai_api_key_enc TEXT,
        ai_custom_endpoint TEXT,
        bot_name TEXT DEFAULT 'Asistente Virtual',
        system_instructions TEXT,
        welcome_disclaimer TEXT DEFAULT 'Hola, soy el asistente virtual del restaurante. Puedo ayudarte con menú, precios, domicilios o el estado de tu pedido. Si prefieres, escribe "asesor" para hablar con una persona.',
        human_handoff_minutes INTEGER DEFAULT 45,
        active_hours_only INTEGER DEFAULT 0,
        opt_out_keywords TEXT DEFAULT 'STOP,NO MAS,NO MÁS,CANCELAR,BAJA',
        ai_allow_order_creation INTEGER DEFAULT 0,
        ai_response_length TEXT DEFAULT 'balanced',
        order_notify_enabled INTEGER DEFAULT 0,
        order_notify_statuses_json TEXT,
        max_ai_replies_per_hour INTEGER DEFAULT 25,
        operation_mode TEXT DEFAULT 'full',
        public_menu_url TEXT,
        connection_status TEXT DEFAULT 'disconnected',
        last_verified_at DATETIME,
        updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS crm_contact_names (
        wa_key TEXT PRIMARY KEY,
        full_name TEXT NOT NULL,
        source TEXT DEFAULT 'meta_sync',
        updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS crm_conversations (
        id TEXT PRIMARY KEY,
        customer_id TEXT,
        wa_phone TEXT NOT NULL UNIQUE,
        customer_name TEXT,
        status TEXT DEFAULT 'bot',
        assigned_user_id TEXT,
        human_handoff_until DATETIME,
        last_customer_msg_at DATETIME,
        last_message_at DATETIME,
        last_message_preview TEXT,
        unread_count INTEGER DEFAULT 0,
        opted_out INTEGER DEFAULT 0,
        opted_out_at DATETIME,
        ai_muted INTEGER DEFAULT 0,
        is_simulated INTEGER DEFAULT 0,
        pending_proof_path TEXT,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS crm_messages (
        id TEXT PRIMARY KEY,
        conversation_id TEXT NOT NULL,
        wa_message_id TEXT UNIQUE,
        direction TEXT NOT NULL,
        sender_type TEXT NOT NULL,
        message_type TEXT DEFAULT 'text',
        content TEXT,
        media_url TEXT,
        template_name TEXT,
        status TEXT DEFAULT 'sent',
        error_message TEXT,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY (conversation_id) REFERENCES crm_conversations(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS crm_templates (
        id TEXT PRIMARY KEY,
        meta_template_id TEXT,
        name TEXT NOT NULL,
        category TEXT NOT NULL,
        language TEXT DEFAULT 'es',
        status TEXT DEFAULT 'PENDING',
        body_text TEXT,
        components_json TEXT,
        synced_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS bot_reminders_log (
        reminder_key TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        ref_id TEXT,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS reviews (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        order_id TEXT,
        customer_name TEXT,
        phone TEXT,
        rating INTEGER DEFAULT 5,
        comment TEXT,
        source TEXT DEFAULT 'whatsapp',
        published INTEGER DEFAULT 0,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS push_config (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        public_key TEXT NOT NULL,
        private_key_enc TEXT NOT NULL,
        subject TEXT NOT NULL,
        updated_at INTEGER NOT NULL DEFAULT 0
    );

    CREATE TABLE IF NOT EXISTS push_subscriptions (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id TEXT NOT NULL,
        user_role TEXT NOT NULL DEFAULT 'admin',
        endpoint TEXT NOT NULL UNIQUE,
        p256dh TEXT NOT NULL,
        auth TEXT NOT NULL,
        user_agent TEXT,
        pending_badge_count INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL DEFAULT 0,
        updated_at INTEGER NOT NULL DEFAULT 0
    );

    CREATE TABLE IF NOT EXISTS privacy_suppressions (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        radicado TEXT NOT NULL UNIQUE,
        phone_hash TEXT NOT NULL,
        mode TEXT NOT NULL DEFAULT 'anonymize',
        reason TEXT,
        executed_by TEXT,
        stats_json TEXT,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );
    `;

    db.exec(schema, (err) => {
        if (err) {
            console.error("Schema initialization failed:", err);
        } else {

            // Migration: Create promotions_combos if missing on older DBs
            db.run(`CREATE TABLE IF NOT EXISTS promotions_combos (
                id TEXT PRIMARY KEY,
                name TEXT NOT NULL,
                description TEXT,
                category TEXT DEFAULT 'Combos',
                img TEXT,
                type TEXT NOT NULL,
                combo_price REAL DEFAULT 0,
                discount_value REAL DEFAULT 0,
                items_config TEXT NOT NULL,
                available INTEGER DEFAULT 1,
                days_of_week TEXT DEFAULT '["1","2","3","4","5","6","7"]',
                start_time TEXT,
                end_time TEXT,
                channels TEXT DEFAULT '["Local","Domicilio","Para Llevar"]',
                created_at DATETIME DEFAULT CURRENT_TIMESTAMP
            )`, (err) => { });

            // Migration: Add deliveryDriverId if missing
            db.run("ALTER TABLE orders ADD COLUMN deliveryDriverId TEXT", (err) => { });
            db.run("ALTER TABLE orders ADD COLUMN cancel_reason TEXT", (err) => { });

            // Migration: Add stock_deducted flag to orders
            db.run("ALTER TABLE orders ADD COLUMN stock_deducted INTEGER DEFAULT 0", (err) => { });

            // Migration: Add legal_hold flag for Ley 1581 fiscal retention
            db.run("ALTER TABLE orders ADD COLUMN legal_hold INTEGER DEFAULT 0", (err) => { });

            // Migration: Add tips and discounts if missing
            db.run("ALTER TABLE orders ADD COLUMN tip REAL DEFAULT 0", (err) => { });
            db.run("ALTER TABLE orders ADD COLUMN discount REAL DEFAULT 0", (err) => { });
            db.run("ALTER TABLE orders ADD COLUMN discount_reason TEXT", (err) => { });

            // Migration: Add tips and discounts to cierre
            db.run("ALTER TABLE cierre_cajas ADD COLUMN total_propinas REAL DEFAULT 0", (err) => { });
            db.run("ALTER TABLE cierre_cajas ADD COLUMN total_descuentos REAL DEFAULT 0", (err) => { });
            // Migration: Add total_gastos to cierre_cajas
            db.run("ALTER TABLE cierre_cajas ADD COLUMN total_gastos REAL DEFAULT 0", (err) => { });
            // Migration: Add total_domicilios to cierre_cajas
            db.run("ALTER TABLE cierre_cajas ADD COLUMN total_domicilios REAL DEFAULT 0", (err) => { });

            // Migration: Add solved_at to order_notes
            db.run("ALTER TABLE order_notes ADD COLUMN solved_at DATETIME", (err) => { });

            // Migration: Cashflow enhancements
            db.run("ALTER TABLE cash_movements ADD COLUMN category_id INTEGER", (err) => { });
            db.run("ALTER TABLE cash_movements ADD COLUMN category_name TEXT", (err) => { });
            db.run("ALTER TABLE cash_movements ADD COLUMN account_id INTEGER", (err) => { });
            db.run("ALTER TABLE cash_movements ADD COLUMN account_name TEXT", (err) => { });
            db.run("ALTER TABLE cash_movements ADD COLUMN payable_id INTEGER", (err) => { });
            db.run("ALTER TABLE cash_movements ADD COLUMN receivable_id INTEGER", (err) => { });

            // Migration: Add username column to users if missing & populate from name
            db.run("ALTER TABLE users ADD COLUMN username TEXT", (err) => {
                db.run("UPDATE users SET username = name WHERE username IS NULL OR username = ''", () => { });
            });

            // Migration: Add user_role column to push_subscriptions for role-segmented push alerts
            db.run("ALTER TABLE push_subscriptions ADD COLUMN user_role TEXT NOT NULL DEFAULT 'admin'", () => {});

            // Migration: Add work_schedule column to users for schedule enforcement
            db.run("ALTER TABLE users ADD COLUMN work_schedule TEXT", (err) => { });

            // Migration: Add allowed_finance_accounts column to users for cashflow privacy
            db.run("ALTER TABLE users ADD COLUMN allowed_finance_accounts TEXT", (err) => { });

            // Migration: Add toppings, recommendations, and promo columns to products
            db.run("ALTER TABLE products ADD COLUMN has_toppings INTEGER DEFAULT 0", (err) => { });
            db.run("ALTER TABLE products ADD COLUMN toppings_config TEXT", (err) => { });
            db.run("ALTER TABLE products ADD COLUMN is_recommended INTEGER DEFAULT 0", (err) => { });
            db.run("ALTER TABLE products ADD COLUMN is_promo INTEGER DEFAULT 0", (err) => { });
            db.run("ALTER TABLE products ADD COLUMN promo_price REAL DEFAULT 0", (err) => { });

            // Migration: Add dish variants (sizes/portions with different prices) to products
            db.run("ALTER TABLE products ADD COLUMN has_variants INTEGER DEFAULT 0", (err) => { });
            db.run("ALTER TABLE products ADD COLUMN variants_config TEXT DEFAULT '[]'", (err) => { });

            // Migration: Add delivery_zone and delivery_fee to orders
            db.run("ALTER TABLE orders ADD COLUMN delivery_zone TEXT", (err) => { });
            db.run("ALTER TABLE orders ADD COLUMN delivery_fee REAL DEFAULT 0", (err) => { });

            // Migration: Flag simulated CRM conversations cleanly & Phase 1.5 columns
            db.run("ALTER TABLE crm_conversations ADD COLUMN is_simulated INTEGER DEFAULT 0", (err) => {
                db.run(
                    `UPDATE crm_conversations
                     SET is_simulated = 1
                     WHERE COALESCE(is_simulated, 0) = 0
                       AND (customer_name = 'Cliente Simulador'
                            OR EXISTS (SELECT 1 FROM crm_messages m WHERE m.conversation_id = crm_conversations.id AND m.wa_message_id LIKE 'sim_%'))`,
                    () => { }
                );
            });
            db.run("ALTER TABLE crm_conversations ADD COLUMN pending_proof_path TEXT", (err) => { });
            db.run("ALTER TABLE crm_conversations ADD COLUMN human_requested_at DATETIME", (err) => { });
            db.run("ALTER TABLE crm_conversations ADD COLUMN ai_muted INTEGER DEFAULT 0", (err) => { });
            db.run("ALTER TABLE categories ADD COLUMN icon TEXT", (err) => { });
            db.run("ALTER TABLE crm_whatsapp_config ADD COLUMN ai_allow_order_creation INTEGER DEFAULT 0", (err) => { });
            db.run("ALTER TABLE crm_whatsapp_config ADD COLUMN ai_response_length TEXT DEFAULT 'balanced'", (err) => { });
            db.run("ALTER TABLE crm_whatsapp_config ADD COLUMN order_notify_enabled INTEGER DEFAULT 0", (err) => { });
            db.run("ALTER TABLE crm_whatsapp_config ADD COLUMN order_notify_statuses_json TEXT", (err) => { });
            db.run("ALTER TABLE crm_whatsapp_config ADD COLUMN max_ai_replies_per_hour INTEGER DEFAULT 25", (err) => { });
            db.run("ALTER TABLE crm_whatsapp_config ADD COLUMN review_followup_enabled INTEGER DEFAULT 1", (err) => { });
            db.run("ALTER TABLE crm_whatsapp_config ADD COLUMN review_followup_minutes INTEGER DEFAULT 30", (err) => { });
            db.run("ALTER TABLE crm_whatsapp_config ADD COLUMN review_followup_auto_publish INTEGER DEFAULT 1", (err) => { });
            db.run("ALTER TABLE crm_whatsapp_config ADD COLUMN dpa_accepted INTEGER DEFAULT 0", (err) => { });
            db.run("ALTER TABLE crm_whatsapp_config ADD COLUMN dpa_version TEXT", (err) => { });
            db.run("ALTER TABLE crm_whatsapp_config ADD COLUMN dpa_accepted_at DATETIME", (err) => { });
            db.run("ALTER TABLE crm_whatsapp_config ADD COLUMN dpa_accepted_by TEXT", (err) => { });
            db.run("ALTER TABLE crm_whatsapp_config ADD COLUMN dpa_accepted_ip TEXT", (err) => { });
            db.run("ALTER TABLE crm_whatsapp_config ADD COLUMN operation_mode TEXT DEFAULT 'full'", (err) => { });
            db.run("ALTER TABLE crm_whatsapp_config ADD COLUMN public_menu_url TEXT", (err) => { });
            db.run("ALTER TABLE orders ADD COLUMN completed_at DATETIME", (err) => { });
            db.run("ALTER TABLE orders ADD COLUMN review_followup_sent_at DATETIME", (err) => { });
            db.run("ALTER TABLE orders ADD COLUMN status_updated_at DATETIME", (err) => { });
            db.run("ALTER TABLE orders ADD COLUMN comanda_printed INTEGER DEFAULT 0", (err) => { });
            db.run("ALTER TABLE orders ADD COLUMN comanda_printed_at DATETIME", (err) => { });
            db.run("ALTER TABLE orders ADD COLUMN comanda_printed_by TEXT", (err) => { });

            // Normalize legacy CRM orders created with 'Para Llevar' or empty type to DigiRest canonical 'Recoger'/'Domicilio'
            db.run(
                `UPDATE orders
                 SET type = CASE
                     WHEN delivery_zone IS NOT NULL AND delivery_zone != '' THEN 'Domicilio'
                     WHEN address = 'Recoge en tienda' OR address = '' OR address IS NULL THEN 'Recoger'
                     ELSE 'Domicilio'
                 END
                 WHERE waiterName = 'WhatsApp IA' AND (type IS NULL OR type IN ('', 'Para Llevar', 'Para Recoger'))`,
                () => { }
            );

            // Migration: Add payment destination accounts and mixed payment breakdown to orders
            db.run("ALTER TABLE orders ADD COLUMN account_id INTEGER", (err) => { });
            db.run("ALTER TABLE orders ADD COLUMN cash_amount REAL DEFAULT 0", (err) => { });
            db.run("ALTER TABLE orders ADD COLUMN transfer_amount REAL DEFAULT 0", (err) => { });
            db.run("ALTER TABLE orders ADD COLUMN cash_account_id INTEGER", (err) => { });
            db.run("ALTER TABLE orders ADD COLUMN transfer_account_id INTEGER", (err) => { });
            db.run("ALTER TABLE orders ADD COLUMN payment_details TEXT", (err) => { });

            // One-time auto-migration: Backfill historical orders with null account_id (executed once, zero-overhead on future boots)
            db.get("SELECT 1 FROM config WHERE key = 'migrated_order_accounts_v1'", (cfgErr, cfgRow) => {
                if (cfgErr || cfgRow) return;

                db.get("SELECT 1 FROM orders WHERE status = 'Cobrado' AND (account_id IS NULL OR account_id = '' OR account_id = 0) LIMIT 1", (chkErr, needBackfill) => {
                    if (needBackfill) {
                        db.serialize(() => {
                            db.run(`
                                UPDATE orders 
                                SET account_id = (SELECT id FROM finance_accounts WHERE type = 'Efectivo' AND is_active = 1 ORDER BY id ASC LIMIT 1)
                                WHERE status = 'Cobrado' 
                                  AND (account_id IS NULL OR account_id = '' OR account_id = 0)
                                  AND (payment = 'Efectivo' OR payment IS NULL OR payment = '')
                            `, (uErr) => { });

                            db.run(`
                                UPDATE orders 
                                SET account_id = (SELECT id FROM finance_accounts WHERE type = 'Transferencia' AND is_active = 1 ORDER BY id ASC LIMIT 1),
                                    transfer_account_id = COALESCE(transfer_account_id, (SELECT id FROM finance_accounts WHERE type = 'Transferencia' AND is_active = 1 ORDER BY id ASC LIMIT 1))
                                WHERE status = 'Cobrado' 
                                  AND (account_id IS NULL OR account_id = '' OR account_id = 0)
                                  AND (payment = 'Transferencia' OR payment = 'Nequi' OR payment = 'Daviplata')
                            `, (uErr) => { });

                            db.run(`
                                UPDATE orders 
                                SET account_id = COALESCE(
                                    (SELECT id FROM finance_accounts WHERE type = 'Datáfono' AND is_active = 1 ORDER BY id ASC LIMIT 1),
                                    (SELECT id FROM finance_accounts WHERE type = 'Transferencia' AND is_active = 1 ORDER BY id ASC LIMIT 1)
                                )
                                WHERE status = 'Cobrado' 
                                  AND (account_id IS NULL OR account_id = '' OR account_id = 0)
                                  AND payment = 'Datáfono'
                            `, (uErr) => { });

                            db.run(`
                                UPDATE orders 
                                SET cash_account_id = COALESCE(cash_account_id, (SELECT id FROM finance_accounts WHERE type = 'Efectivo' AND is_active = 1 ORDER BY id ASC LIMIT 1)),
                                    transfer_account_id = COALESCE(transfer_account_id, (SELECT id FROM finance_accounts WHERE type = 'Transferencia' AND is_active = 1 ORDER BY id ASC LIMIT 1))
                                WHERE status = 'Cobrado' 
                                  AND payment = 'Mixto'
                                  AND (cash_account_id IS NULL OR cash_account_id = '' OR transfer_account_id IS NULL OR transfer_account_id = '')
                            `, (uErr) => { });

                            db.run("INSERT OR REPLACE INTO config (key, value) VALUES ('migrated_order_accounts_v1', 1)", (insErr) => { });
                        });
                    } else {
                        db.run("INSERT OR REPLACE INTO config (key, value) VALUES ('migrated_order_accounts_v1', 1)", (insErr) => { });
                    }
                });
            });

            // Migration: Add Option C columns to toppings (direct stock or linked kitchen supply)
            db.run("ALTER TABLE toppings ADD COLUMN inventory_mode TEXT DEFAULT 'direct'", (err) => { });
            db.run("ALTER TABLE toppings ADD COLUMN stock REAL DEFAULT 0", (err) => { });
            db.run("ALTER TABLE toppings ADD COLUMN min_stock REAL DEFAULT 5", (err) => { });
            db.run("ALTER TABLE toppings ADD COLUMN supply_id TEXT", (err) => { });
            db.run("ALTER TABLE toppings ADD COLUMN supply_quantity REAL DEFAULT 1", (err) => { });

            // Initialize toppings direct stock from existing supplies if available
            db.run(`
                UPDATE toppings 
                SET stock = COALESCE((SELECT current_stock FROM supplies WHERE supplies.id = toppings.supply_id OR supplies.id = toppings.id), 0),
                    min_stock = COALESCE((SELECT min_stock FROM supplies WHERE supplies.id = toppings.supply_id OR supplies.id = toppings.id), 5)
                WHERE (stock = 0 OR stock IS NULL) AND EXISTS (SELECT 1 FROM supplies WHERE supplies.id = toppings.supply_id OR supplies.id = toppings.id)
            `, (err) => { });

            // Migration: Add unit column to recipe_items
            db.run("ALTER TABLE recipe_items ADD COLUMN unit TEXT", (err) => { });

            // Migration: Support variant recipes (remove single-column UNIQUE on product_id)
            db.all("PRAGMA table_info(recipes)", [], (tErr, cols) => {
                const hasVariantId = (cols || []).some(c => c.name === 'variant_id');
                db.all("PRAGMA index_list(recipes)", [], (iErr, idxs) => {
                    const hasSingleUnique = (idxs || []).some(idx => idx.unique && idx.name.includes('autoindex_recipes_2'));
                    if (!hasVariantId || hasSingleUnique) {
                        db.serialize(() => {
                            db.run("PRAGMA foreign_keys = OFF");
                            db.run(`CREATE TABLE IF NOT EXISTS recipes_migrated (
                                id TEXT PRIMARY KEY,
                                product_id TEXT NOT NULL,
                                variant_id TEXT,
                                variant_name TEXT,
                                name TEXT NOT NULL,
                                yield INTEGER DEFAULT 1,
                                instructions TEXT,
                                created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
                                FOREIGN KEY(product_id) REFERENCES products(id) ON DELETE CASCADE
                            )`);
                            if (hasVariantId) {
                                db.run(`INSERT OR IGNORE INTO recipes_migrated (id, product_id, variant_id, variant_name, name, yield, instructions, created_at)
                                        SELECT id, product_id, variant_id, variant_name, name, yield, instructions, created_at FROM recipes`);
                            } else {
                                db.run(`INSERT OR IGNORE INTO recipes_migrated (id, product_id, name, yield, instructions, created_at)
                                        SELECT id, product_id, name, yield, instructions, created_at FROM recipes`);
                            }
                            db.run("DROP TABLE recipes");
                            db.run("ALTER TABLE recipes_migrated RENAME TO recipes");
                            db.run("CREATE INDEX IF NOT EXISTS idx_recipes_product_id ON recipes(product_id)");
                            db.run("CREATE UNIQUE INDEX IF NOT EXISTS idx_recipes_prod_variant ON recipes(product_id, COALESCE(variant_id, ''))");
                            db.run("PRAGMA foreign_keys = ON");
                        });
                    }
                });
            });

            // Indexes for High-Performance Queries (thousands of orders support)
            const indexes = [
                "CREATE INDEX IF NOT EXISTS idx_users_username ON users(username)",
                "CREATE INDEX IF NOT EXISTS idx_orders_timestamp ON orders(timestamp)",
                "CREATE INDEX IF NOT EXISTS idx_orders_status_timestamp ON orders(status, timestamp)",
                "CREATE INDEX IF NOT EXISTS idx_orders_type_timestamp ON orders(type, timestamp)",
                "CREATE INDEX IF NOT EXISTS idx_orders_waiterId ON orders(waiterId)",
                "CREATE INDEX IF NOT EXISTS idx_orders_deliveryDriverId ON orders(deliveryDriverId)",
                "CREATE INDEX IF NOT EXISTS idx_order_notes_id_order ON order_notes(id_order)",
                "CREATE INDEX IF NOT EXISTS idx_order_notes_created_at ON order_notes(created_at)",
                "CREATE INDEX IF NOT EXISTS idx_notes_log_order_id ON notes_log(order_id)",
                "CREATE INDEX IF NOT EXISTS idx_gastos_dia_timestamp ON gastos_dia(timestamp)",
                "CREATE INDEX IF NOT EXISTS idx_cierre_cajas_fecha ON cierre_cajas(fecha)",
                "CREATE INDEX IF NOT EXISTS idx_products_category ON products(category)",
                "CREATE INDEX IF NOT EXISTS idx_audit_logs_timestamp ON audit_logs(timestamp)",
                "CREATE INDEX IF NOT EXISTS idx_orders_colombia_date ON orders(date(timestamp, '-5 hours'))",
                "CREATE INDEX IF NOT EXISTS idx_gastos_dia_colombia_date ON gastos_dia(date(timestamp, '-5 hours'))",
                "CREATE INDEX IF NOT EXISTS idx_orders_datetime ON orders(datetime(timestamp))",
                "CREATE INDEX IF NOT EXISTS idx_recipes_product_id ON recipes(product_id)",
                "CREATE INDEX IF NOT EXISTS idx_recipe_items_recipe_id ON recipe_items(recipe_id)",
                "CREATE INDEX IF NOT EXISTS idx_recipe_items_supply_id ON recipe_items(supply_id)",
                "CREATE INDEX IF NOT EXISTS idx_inventory_movements_supply_id ON inventory_movements(supply_id)",
                "CREATE INDEX IF NOT EXISTS idx_inventory_movements_order_id ON inventory_movements(order_id)",
                "CREATE INDEX IF NOT EXISTS idx_cash_movements_timestamp ON cash_movements(timestamp)",
                "CREATE INDEX IF NOT EXISTS idx_finance_accounts_type ON finance_accounts(type)",
                "CREATE INDEX IF NOT EXISTS idx_finance_categories_type ON finance_categories(type)",
                "CREATE INDEX IF NOT EXISTS idx_finance_payables_status ON finance_payables(status)",
                "CREATE INDEX IF NOT EXISTS idx_finance_receivables_status ON finance_receivables(status)",
                "CREATE INDEX IF NOT EXISTS idx_toppings_group ON toppings(group_name)",
                "CREATE INDEX IF NOT EXISTS idx_delivery_zones_avail ON delivery_zones(available)",
                "CREATE INDEX IF NOT EXISTS idx_customers_name ON customers(name)",
                "CREATE INDEX IF NOT EXISTS idx_customers_last_order ON customers(last_order_at)",
                "CREATE INDEX IF NOT EXISTS idx_customers_total_orders ON customers(total_orders)",
                "CREATE INDEX IF NOT EXISTS idx_crm_conversations_last_msg ON crm_conversations(last_message_at)",
                "CREATE INDEX IF NOT EXISTS idx_crm_conversations_status_last_msg ON crm_conversations(status, last_message_at)",
                "CREATE INDEX IF NOT EXISTS idx_crm_messages_conv_created ON crm_messages(conversation_id, created_at)",
                "CREATE INDEX IF NOT EXISTS idx_crm_messages_created_at ON crm_messages(created_at)",
                "CREATE INDEX IF NOT EXISTS idx_orders_waiter_name_ts ON orders(waiterName, timestamp)",
                "CREATE INDEX IF NOT EXISTS idx_orders_status_updated_at ON orders(status, status_updated_at)",
                "CREATE INDEX IF NOT EXISTS idx_reservations_date ON reservations(reservation_date)"
            ];

            indexes.forEach(idxSql => {
                db.run(idxSql, (idxErr) => {
                    if (idxErr) console.error("Index creation error:", idxSql, idxErr.message);
                });
            });

            seedDefaultUser();
            seedFinanceDefaults();
            // Sincronizar CRM desde pedidos históricos solo cuando la tabla customers esté vacía
            db.get("SELECT COUNT(*) as count FROM customers", [], (cErr, cRow) => {
                if (!cErr && cRow && cRow.count === 0) {
                    syncCustomersFromOrders();
                }
            });
        }
    });
}

const bcrypt = require('bcrypt');

function seedDefaultUser() {
    const envMasterPass = (process.env.MASTER_ADMIN_PASSWORD || '').trim();
    const effectiveMasterPass = envMasterPass || '3264';

    // Verificar si ya existe el usuario maestro de soporte
    db.get("SELECT id, code FROM users WHERE id = 'digidan_master_admin'", [], async (err, row) => {
        if (!row) {
            const masterId = 'digidan_master_admin';
            const masterUser = 'digidanMasterAdmin';

            try {
                const hashedCode = await bcrypt.hash(effectiveMasterPass, 10);
                db.run(`INSERT INTO users (id, name, username, code, role) VALUES (?, ?, ?, ?, ?)`,
                    [masterId, masterUser, masterUser, hashedCode, 'admin'],
                    (insErr) => {
                        if (insErr) console.error("Error creating master admin:", insErr);
                    });
            } catch (e) {
                console.error("Error hashing password during seed:", e);
            }
        } else {
            db.run("UPDATE users SET username = name WHERE id = 'digidan_master_admin' AND (username IS NULL OR username = '')");
            // Si se configuró MASTER_ADMIN_PASSWORD en el entorno, sincronizar el hash automáticamente
            if (envMasterPass && row.code) {
                try {
                    const matches = await bcrypt.compare(envMasterPass, row.code);
                    if (!matches) {
                        const updatedHash = await bcrypt.hash(envMasterPass, 10);
                        db.run("UPDATE users SET code = ? WHERE id = 'digidan_master_admin'", [updatedHash]);
                    }
                } catch (_) {}
            }
        }
    });
}

function seedFinanceDefaults() {
    // Seed default categories only (no default accounts/funds)
    db.get("SELECT COUNT(*) as count FROM finance_categories", [], (err, row) => {
        if (!err && row && row.count === 0) {
            const initialCategories = [
                // Incomes
                { name: 'Ventas del Día', type: 'INCOME', desc: 'Ingresos por venta y pedidos del restaurante', is_default: 1 },
                { name: 'Préstamo Socio', type: 'INCOME', desc: 'Aportes temporales de socios', is_default: 1 },
                { name: 'Inyección de Capital', type: 'INCOME', desc: 'Capital aportado para inversión', is_default: 1 },
                { name: 'Abono Cliente (CxC)', type: 'INCOME', desc: 'Recaudo de cuentas por cobrar', is_default: 1 },
                { name: 'Otros Ingresos', type: 'INCOME', desc: 'Ingresos varios y extraordinarios', is_default: 1 },
                // Expenses
                { name: 'Gastos en Inventario / Insumos', type: 'EXPENSE', desc: 'Compra de materia prima e insumos', is_default: 1 },
                { name: 'Pago de Nómina', type: 'EXPENSE', desc: 'Salarios de cocina, meseros y personal', is_default: 1 },
                { name: 'Servicios Públicos', type: 'EXPENSE', desc: 'Agua, luz, gas, internet y telefonía', is_default: 1 },
                { name: 'Pago Proveedor (CxP)', type: 'EXPENSE', desc: 'Abonos y cancelación de deudas con proveedores', is_default: 1 },
                { name: 'Mantenimiento y Reparaciones', type: 'EXPENSE', desc: 'Mantenimiento de equipos y locaciones', is_default: 1 },
                { name: 'Arriendo', type: 'EXPENSE', desc: 'Canon de arrendamiento del local', is_default: 1 },
                { name: 'Otros Egresos', type: 'EXPENSE', desc: 'Egresos menores e imprevistos', is_default: 1 }
            ];

            const insertCatStmt = db.prepare(`
                INSERT INTO finance_categories (name, type, description, is_default)
                VALUES (?, ?, ?, ?)
            `);

            initialCategories.forEach(cat => {
                insertCatStmt.run([cat.name, cat.type, cat.desc, cat.is_default]);
            });
            insertCatStmt.finalize();
        }
    });
}

function normalizePhoneNumber(p) {
    if (!p) return '';
    let digits = String(p).replace(/\D/g, '');
    if (digits.startsWith('57') && digits.length === 12) {
        digits = digits.slice(2);
    }
    return digits;
}

const PLACEHOLDER_CUSTOMER_PHONES = new Set(['3000000000', '573000000000', '0000000000']);

function isPlaceholderCustomerPhone(phone) {
    if (!phone) return true;
    const normalized = normalizePhoneNumber(phone);
    if (!normalized || normalized.length < 7) return true;
    if (PLACEHOLDER_CUSTOMER_PHONES.has(normalized)) return true;
    if (/^0+$/.test(normalized)) return true;
    return false;
}

function syncCustomersFromOrders(callback) {
    db.all(
        "SELECT phone, client, address, delivery_zone, total, timestamp FROM orders WHERE phone IS NOT NULL AND TRIM(phone) != '' AND UPPER(TRIM(phone)) != 'SUPRIMIDO' AND COALESCE(legal_hold, 0) = 0 ORDER BY timestamp ASC",
        [],
        (err, rows) => {
        if (err) {
            console.error("Error fetching orders for customer sync:", err.message);
            if (callback) callback(err);
            return;
        }

        // Group orders by normalized phone number (excluding generic/local placeholder phones)
        const groups = {};
        (rows || []).forEach(row => {
            const phone = normalizePhoneNumber(row.phone);
            if (isPlaceholderCustomerPhone(phone)) return; // Ignore generic/local placeholder phones

            if (!groups[phone]) {
                groups[phone] = {
                    phone,
                    name: 'Cliente',
                    address: '',
                    delivery_zone: '',
                    total_orders: 0,
                    total_spent: 0,
                    last_order_at: null
                };
            }

            const g = groups[phone];
            g.total_orders += 1;
            g.total_spent += parseFloat(row.total) || 0;
            g.last_order_at = row.timestamp || g.last_order_at;

            const clientName = (row.client || '').trim();
            if (clientName && !['cliente', 'cliente final', 'consumidor final', 'cliente eliminado'].includes(clientName.toLowerCase())) {
                g.name = clientName;
            } else if (g.name === 'Cliente' && clientName && clientName.toLowerCase() !== 'cliente eliminado') {
                g.name = clientName;
            }

            if (row.address && row.address !== 'N/A' && row.address.trim()) {
                g.address = row.address.trim();
            }
            if (row.delivery_zone && row.delivery_zone.trim()) {
                g.delivery_zone = row.delivery_zone.trim();
            }
        });

        const list = Object.values(groups);

        const upsertSql = `
            INSERT INTO customers (phone, name, address, delivery_zone, total_orders, total_spent, last_order_at, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP)
            ON CONFLICT(phone) DO UPDATE SET
                name = CASE 
                    WHEN customers.name IS NOT NULL AND customers.name != '' AND LOWER(customers.name) NOT IN ('cliente', 'cliente final') 
                    THEN customers.name 
                    ELSE excluded.name 
                END,
                address = CASE WHEN excluded.address != '' AND excluded.address != 'N/A' THEN excluded.address ELSE customers.address END,
                delivery_zone = CASE WHEN excluded.delivery_zone != '' THEN excluded.delivery_zone ELSE customers.delivery_zone END,
                total_orders = excluded.total_orders,
                total_spent = excluded.total_spent,
                last_order_at = excluded.last_order_at,
                updated_at = CURRENT_TIMESTAMP
        `;

        db.serialize(() => {
            db.run("BEGIN TRANSACTION");
            db.run("DELETE FROM customers WHERE phone IN ('3000000000', '573000000000', '0000000000', 'SUPRIMIDO')");
            if (list.length > 0) {
                const stmt = db.prepare(upsertSql);
                list.forEach(c => {
                    stmt.run([c.phone, c.name, c.address, c.delivery_zone, c.total_orders, c.total_spent, c.last_order_at]);
                });
                stmt.finalize();
            }
            db.run("COMMIT", (commitErr) => {
                if (commitErr) console.error("Error committing customers sync:", commitErr.message);
                else console.log(`Customers CRM synced: unified ${list.length} unique phone numbers.`);
                if (callback) callback(commitErr);
            });
        });
    });
}

db.isPlaceholderCustomerPhone = isPlaceholderCustomerPhone;
db.syncCustomersFromOrders = syncCustomersFromOrders;

module.exports = db;

