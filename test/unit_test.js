import assert from 'node:assert'
import { Migrations, ClassMigrations, toTableName } from '../migrations.js'
import { Migrations as CMigrations, ClassMigrations as CClassMigrations } from '../cmigrations.js'

function createMockDb() {
  const meta = new Map()
  const executedStatements = []
  const appliedMigrations = new Map()

  const mockDb = {
    meta,
    executedStatements,
    appliedMigrations,
    prepare(sql) {
      let boundArgs = []
      return {
        bind(...args) {
          boundArgs = args
          return this
        },
        async run() {
          executedStatements.push(sql)

          if (sql.startsWith('PRAGMA table_list')) {
            return { results: [] }
          }
          if (sql.startsWith('PRAGMA table_info')) {
            return { results: [] }
          }
          if (sql.startsWith('PRAGMA index_list')) {
            return { results: [] }
          }
          if (sql.includes('INSERT OR REPLACE INTO _migration_meta') || sql.includes('INSERT INTO _migration_meta')) {
            if (sql.includes("'schemaHash'")) {
              meta.set('schemaHash', boundArgs[0])
            } else if (sql.includes("'schema_hash'")) {
              meta.set('schema_hash', boundArgs[0])
            } else {
              const key = boundArgs[0] || 'schemaHash'
              const val = boundArgs[1] || boundArgs[0]
              meta.set(key, val)
            }
          }
          if (sql.includes('INSERT INTO _migrations') || sql.includes('INSERT OR REPLACE INTO _migrations')) {
            const id = boundArgs[0]
            const hash = boundArgs[1]
            appliedMigrations.set(id, hash)
          }
          if (sql.includes('SELECT id, hash FROM _migrations')) {
            const results = Array.from(appliedMigrations.entries()).map(([id, hash]) => ({ id, hash }))
            return { results }
          }
          return { success: true }
        },
        async first(col) {
          if (sql.includes("key = 'schemaHash'") || sql.includes('key = "schemaHash"')) {
            return meta.get('schemaHash') || null
          }
          if (sql.includes("key = 'schema_hash'") || sql.includes('key = "schema_hash"')) {
            return meta.get('schema_hash') || null
          }
          return null
        },
      }
    },
  }

  return mockDb
}

async function runUnitTests() {
  console.log('Running unified Migrations unit tests...')

  // Test 1: Export compatibility
  assert.strictEqual(Migrations, ClassMigrations, 'ClassMigrations should be alias of Migrations')
  assert.strictEqual(Migrations, CMigrations, 'cmigrations.js re-export should match')
  assert.strictEqual(ClassMigrations, CClassMigrations, 'cmigrations.js ClassMigrations re-export should match')

  // Test 2: Schema creation, partial indexes, and camelCase schemaHash
  {
    const mockDb = createMockDb()

    class Email {
      static properties = {
        id: { type: String, primaryKey: true },
        status: {
          type: String,
          index: { where: 'status != "archived"' },
        },
        email: {
          type: String,
          index: { unique: true, where: 'deletedAt IS NULL', name: 'idx_custom_email' },
        },
        data: {
          type: Object,
          direction: {
            type: String,
            index: { where: 'json_extract(data, \'$.direction\') != "outgoing"' },
          },
        },
      }

      static indexes = [
        ['threadId', 'data.direction'],
        {
          columns: ['threadId', 'status'],
          where: 'deletedAt IS NULL',
          name: 'custom_composite_partial_idx',
        },
        {
          columns: ['threadId', 'data.direction DESC'],
          unique: true,
          where: 'status = "active"',
        },
      ]
    }

    const migrations = new Migrations(mockDb, [Email])
    await migrations.run()

    // Assert single partial index
    assert(
      mockDb.executedStatements.some((stmt) =>
        stmt.includes('CREATE INDEX IF NOT EXISTS emails_status_idx ON emails (status) WHERE status != "archived"')
      ),
      'Should create single partial index'
    )

    // Assert single partial index with custom name & unique
    assert(
      mockDb.executedStatements.some((stmt) =>
        stmt.includes('CREATE UNIQUE INDEX IF NOT EXISTS idx_custom_email ON emails (email) WHERE deletedAt IS NULL')
      ),
      'Should create unique partial index with custom name'
    )

    // Assert JSON sub-field partial index
    assert(
      mockDb.executedStatements.some((stmt) =>
        stmt.includes(
          "CREATE INDEX IF NOT EXISTS emails_data_direction_idx ON emails (json_extract(data, '$.direction')) WHERE json_extract(data, '$.direction') != \"outgoing\""
        )
      ),
      'Should create JSON sub-field partial index'
    )

    // Assert composite standard index
    assert(
      mockDb.executedStatements.some((stmt) =>
        stmt.includes(
          "CREATE INDEX IF NOT EXISTS emails_threadId_data_direction_idx ON emails (threadId, json_extract(data, '$.direction'))"
        )
      ),
      'Should create composite index'
    )

    // Assert composite partial index with custom name
    assert(
      mockDb.executedStatements.some((stmt) =>
        stmt.includes(
          'CREATE INDEX IF NOT EXISTS custom_composite_partial_idx ON emails (threadId, status) WHERE deletedAt IS NULL'
        )
      ),
      'Should create composite partial index with custom name'
    )

    // Assert composite unique partial index with sort
    assert(
      mockDb.executedStatements.some((stmt) =>
        stmt.includes(
          "CREATE UNIQUE INDEX IF NOT EXISTS emails_threadId_data_direction_DESC_idx ON emails (threadId, json_extract(data, '$.direction') DESC) WHERE status = \"active\""
        )
      ),
      'Should create composite unique partial index with sort and where clause'
    )

    // Assert camelCase schemaHash stored
    assert(
      mockDb.executedStatements.some((stmt) =>
        stmt.includes("INSERT OR REPLACE INTO _migration_meta (key, value) VALUES ('schemaHash', ?)")
      ),
      'Should store schemaHash in _migration_meta using camelCase key'
    )

    assert(mockDb.meta.get('schemaHash'), 'schemaHash should be saved in meta')
  }

  // Test 3: Arbitrary SQL migrations, functions, objects, and class-level static migrations
  {
    const mockDb = createMockDb()
    let asyncFunctionRan = false

    class User {
      static properties = {
        id: { type: String, primaryKey: true },
        role: { type: String },
      }

      static migrations = [
        `UPDATE users SET role = 'member' WHERE role IS NULL`,
        {
          id: 'seed-admin-user',
          up: `INSERT OR IGNORE INTO users (id, role) VALUES ('admin', 'superuser')`,
        },
      ]
    }

    async function BackfillUsers(db) {
      await db.prepare(`UPDATE users SET role = 'backfilled' WHERE role = 'member'`).run()
    }

    const migrations = new Migrations(mockDb, [
      User,
      BackfillUsers,
      `UPDATE settings SET initialized = 1 WHERE initialized IS NULL`,
      {
        id: 'custom-async-migration',
        up: async (db) => {
          asyncFunctionRan = true
          await db.prepare(`UPDATE users SET role = 'root' WHERE id = 'admin'`).run()
        },
      },
    ])

    await migrations.run()

    // Verify executions
    assert(
      mockDb.executedStatements.some((s) => s.includes("UPDATE users SET role = 'member' WHERE role IS NULL")),
      'Class static SQL migration should execute'
    )
    assert(
      mockDb.executedStatements.some((s) => s.includes("INSERT OR IGNORE INTO users (id, role) VALUES ('admin', 'superuser')")),
      'Class static object migration should execute'
    )
    assert(
      mockDb.executedStatements.some((s) => s.includes("UPDATE users SET role = 'backfilled' WHERE role = 'member'")),
      'Capitalized named function migration should execute'
    )
    assert(
      mockDb.executedStatements.some((s) => s.includes("UPDATE settings SET initialized = 1 WHERE initialized IS NULL")),
      'Top-level SQL migration should execute'
    )
    assert(asyncFunctionRan, 'Async function migration should execute')
    assert(
      mockDb.executedStatements.some((s) => s.includes("UPDATE users SET role = 'root' WHERE id = 'admin'")),
      'Async migration inner statement should execute'
    )

    // Verify _migrations table recording
    assert(mockDb.appliedMigrations.has('seed-admin-user'), 'Custom ID migration should be recorded in _migrations')
    assert(mockDb.appliedMigrations.has('BackfillUsers'), 'Capitalized named function migration should be recorded in _migrations')
    assert(mockDb.appliedMigrations.has('custom-async-migration'), 'Async function migration should be recorded in _migrations')
    assert(mockDb.appliedMigrations.size >= 5, 'All arbitrary migrations should be tracked in _migrations')
  }

  // Test 4: Fast-path skip when schemaHash matches
  {
    const mockDb = createMockDb()

    class Item {
      static properties = {
        id: { type: String, primaryKey: true },
      }
    }

    const m1 = new Migrations(mockDb, [Item, `UPDATE items SET val = 1`])
    await m1.run()

    const initialStatementCount = mockDb.executedStatements.length

    // Second run with matching hash
    const m2 = new Migrations(mockDb, [Item, `UPDATE items SET val = 1`])
    await m2.run()

    // Second run should only do SELECT schemaHash and exit immediately
    const statementsAfterSecondRun = mockDb.executedStatements.length
    assert.strictEqual(
      statementsAfterSecondRun,
      initialStatementCount,
      'Second run should skip all DDL and migration execution when schemaHash matches'
    )
  }

  // Test 5: Adding a new arbitrary migration only runs the new one
  {
    const mockDb = createMockDb()

    class Item {
      static properties = {
        id: { type: String, primaryKey: true },
      }
    }

    const m1 = new Migrations(mockDb, [Item, `UPDATE items SET v = 1`])
    await m1.run()

    // Clear executed statements log to test only what runs in the second phase
    mockDb.executedStatements.length = 0

    // Add a second arbitrary migration
    let migration2Ran = false
    const m2 = new Migrations(mockDb, [
      Item,
      `UPDATE items SET v = 1`,
      {
        id: 'migration-2',
        up: async (db) => {
          migration2Ran = true
        },
      },
    ])
    await m2.run()

    assert(migration2Ran, 'New migration should run')
    assert(mockDb.appliedMigrations.has('migration-2'), 'New migration should be recorded')
  }

  // Test 6: Deleting an old arbitrary migration cleanly updates schemaHash without errors
  {
    const mockDb = createMockDb()

    class Item {
      static properties = {
        id: { type: String, primaryKey: true },
      }
    }

    const m1 = new Migrations(mockDb, [Item, `UPDATE items SET temp = 1`])
    await m1.run()

    const oldHash = mockDb.meta.get('schemaHash')

    // Developer removes the old arbitrary migration
    const m2 = new Migrations(mockDb, [Item])
    await m2.run()

    const newHash = mockDb.meta.get('schemaHash')
    assert.notStrictEqual(oldHash, newHash, 'schemaHash should update when an arbitrary migration is removed')
  }

  // Test 7: Dropping removed indexes & protecting SQLite autoindexes (mock DB)
  {
    const existingIndexes = [
      { seq: 0, name: 'sqlite_autoindex_products_1', unique: 1, origin: 'pk', partial: 0 },
      { seq: 1, name: 'sqlite_autoindex_products_2', unique: 1, origin: 'u', partial: 0 },
      { seq: 2, name: 'products_price_idx', unique: 0, origin: 'c', partial: 0 },
      { seq: 3, name: 'products_oldField_idx', unique: 0, origin: 'c', partial: 0 },
      { seq: 4, name: 'idx_custom_removed', unique: 1, origin: 'c', partial: 1 },
      { seq: 5, name: 'products_cat_name_idx', unique: 0, origin: 'c', partial: 0 },
    ]
    const executedStatements = []
    const mockDb = {
      prepare(sql) {
        return {
          bind() {
            return this
          },
          async run() {
            executedStatements.push(sql)
            if (sql.startsWith('PRAGMA table_list')) {
              return { results: [{ name: 'products' }] }
            }
            if (sql.startsWith('PRAGMA table_info')) {
              return { results: [{ name: 'id' }, { name: 'price' }] }
            }
            if (sql.startsWith('PRAGMA index_list')) {
              return { results: existingIndexes }
            }
            return { success: true }
          },
          async first() {
            return null
          },
        }
      },
    }

    class Product {
      static properties = {
        id: { type: String, primaryKey: true },
        price: { type: Number, index: true },
      }
    }

    const migrations = new Migrations(mockDb, [Product])
    await migrations.run()

    assert(
      executedStatements.some((s) => s === 'DROP INDEX IF EXISTS "products_oldField_idx"'),
      'Should drop removed single-column index'
    )
    assert(
      executedStatements.some((s) => s === 'DROP INDEX IF EXISTS "idx_custom_removed"'),
      'Should drop removed custom-named index'
    )
    assert(
      executedStatements.some((s) => s === 'DROP INDEX IF EXISTS "products_cat_name_idx"'),
      'Should drop removed composite index'
    )
    assert(
      !executedStatements.some((s) => s.includes('sqlite_autoindex_products_1')),
      'Should never drop primary key autoindex'
    )
    assert(
      !executedStatements.some((s) => s.includes('sqlite_autoindex_products_2')),
      'Should never drop unique constraint autoindex'
    )
    assert(
      !executedStatements.some((s) => s.includes('DROP INDEX') && s.includes('products_price_idx')),
      'Should not drop still-declared index'
    )
    assert(
      !executedStatements.some((s) => s.includes('CREATE') && s.includes('products_price_idx')),
      'Should not recreate unchanged index'
    )
  }

  // Test 8: Fallback metadata mismatch detection when sqlite_master returns no rows (mock DB)
  {
    const executedStatements = []
    const mockDb = {
      prepare(sql) {
        return {
          bind() {
            return this
          },
          async run() {
            executedStatements.push(sql)
            if (sql.startsWith('PRAGMA table_list')) {
              return { results: [{ name: 'users' }] }
            }
            if (sql.startsWith('PRAGMA table_info')) {
              return { results: [{ name: 'id' }, { name: 'email' }] }
            }
            if (sql.startsWith('PRAGMA index_list')) {
              return {
                results: [
                  { seq: 0, name: 'sqlite_autoindex_users_1', unique: 1, origin: 'pk', partial: 0 },
                  { seq: 1, name: 'users_email_idx', unique: 0, origin: 'c', partial: 0 },
                ],
              }
            }
            return { success: true }
          },
          async first() {
            return null
          },
        }
      },
    }

    class User {
      static properties = {
        id: { type: String, primaryKey: true },
        email: { type: String, index: { unique: true } },
      }
    }

    const migrations = new Migrations(mockDb, [User])
    await migrations.run()

    const dropIdx = executedStatements.findIndex((s) => s === 'DROP INDEX IF EXISTS "users_email_idx"')
    const createIdx = executedStatements.findIndex((s) =>
      s.includes('CREATE UNIQUE INDEX IF NOT EXISTS users_email_idx ON users (email)')
    )
    assert(dropIdx !== -1, 'Should drop index when unique flag changed')
    assert(createIdx !== -1, 'Should recreate index with UNIQUE')
    assert(dropIdx < createIdx, 'Should drop old index before recreating it')
  }

  // Test 9: Real SQLite end-to-end declarative index drop & update lifecycle
  let DatabaseSync
  try {
    ;({ DatabaseSync } = await import('node:sqlite'))
  } catch {
    console.log('Skipping node:sqlite end-to-end tests (node:sqlite unavailable on this Node version)')
  }

  if (DatabaseSync) {
    const sqlite = new DatabaseSync(':memory:')
    const executedSql = []

    const d1Adapter = {
      prepare(sql) {
        let boundArgs = []
        return {
          bind(...args) {
            boundArgs = args
            return this
          },
          async run() {
            executedSql.push(sql)
            const stmt = sqlite.prepare(sql)
            const trimmed = sql.trim().toUpperCase()
            if (trimmed.startsWith('SELECT') || trimmed.startsWith('PRAGMA')) {
              const results = stmt.all(...boundArgs)
              return { results, success: true }
            }
            stmt.run(...boundArgs)
            return { success: true }
          },
          async first(col) {
            const stmt = sqlite.prepare(sql)
            const row = stmt.get(...boundArgs)
            if (!row) return null
            return col ? row[col] : row
          },
        }
      },
    }

    const getUserIndexes = () =>
      sqlite
        .prepare('PRAGMA index_list("products")')
        .all()
        .filter((i) => i.origin === 'c')
        .map((i) => i.name)
        .sort()

    // Step 1: Initial creation with all index types
    class Product {
      static properties = {
        id: { type: String, primaryKey: true },
        sku: { type: String, index: { unique: true } },
        price: { type: Number, index: 'DESC' },
        categoryId: { type: String },
        name: { type: String },
        status: {
          type: String,
          index: { where: "status != 'archived'", name: 'idx_active_status' },
        },
        data: {
          type: Object,
          brand: { type: String, index: true },
          rating: { type: Number, index: 'DESC' },
        },
      }

      static indexes = [
        ['categoryId', 'name'],
        { columns: ['categoryId', 'price'], where: 'price > 0', name: 'idx_cat_price' },
      ]
    }

    await new Migrations(d1Adapter, [Product]).run()
    assert.deepStrictEqual(getUserIndexes(), [
      'idx_active_status',
      'idx_cat_price',
      'products_categoryId_name_idx',
      'products_data_brand_idx',
      'products_data_rating_DESC_idx',
      'products_price_DESC_idx',
      'products_sku_idx',
    ])

    // Step 2: Add an unrelated column — unchanged indexes must NOT be dropped or recreated
    executedSql.length = 0
    Product.properties.notes = { type: String }
    await new Migrations(d1Adapter, [Product]).run()

    assert(
      !executedSql.some((s) => s.startsWith('DROP INDEX')),
      'Adding a column should not drop unchanged indexes'
    )
    assert(
      !executedSql.some((s) => s.startsWith('CREATE') && s.includes('INDEX')),
      'Adding a column should not recreate unchanged indexes'
    )

    // Step 3: Remove single, custom-named, JSON sub-field, and composite indexes
    delete Product.properties.sku.index
    delete Product.properties.status.index
    delete Product.properties.data.rating.index
    Product.indexes = []

    await new Migrations(d1Adapter, [Product]).run()
    assert.deepStrictEqual(
      getUserIndexes(),
      ['products_data_brand_idx', 'products_price_DESC_idx'],
      'Removed indexes should be dropped from SQLite'
    )

    // Verify PK autoindex was preserved
    const allAfterDrop = sqlite.prepare('PRAGMA index_list("products")').all()
    assert(
      allAfterDrop.some((i) => i.origin === 'pk'),
      'Primary key autoindex should still exist after dropping user indexes'
    )

    // Step 4: Change sort direction (DESC -> ASC) drops old index and creates new index
    Product.properties.price.index = 'ASC'
    await new Migrations(d1Adapter, [Product]).run()
    assert.deepStrictEqual(
      getUserIndexes(),
      ['products_data_brand_idx', 'products_price_ASC_idx'],
      'Changing sort direction should drop old DESC index and create new ASC index'
    )

    // Step 5: Modify definition under the same custom index name (unique + where changed)
    Product.properties.email = {
      type: String,
      index: { where: 'email IS NOT NULL', name: 'idx_email' },
    }
    await new Migrations(d1Adapter, [Product]).run()

    Product.properties.email.index = {
      unique: true,
      where: "email != ''",
      name: 'idx_email',
    }
    await new Migrations(d1Adapter, [Product]).run()

    const emailIndexMeta = sqlite
      .prepare('PRAGMA index_list("products")')
      .all()
      .find((i) => i.name === 'idx_email')
    assert.strictEqual(emailIndexMeta.unique, 1, 'Recreated idx_email should now be unique')

    const emailIndexMaster = sqlite
      .prepare("SELECT sql FROM sqlite_master WHERE type = 'index' AND name = 'idx_email'")
      .get()
    assert.strictEqual(
      emailIndexMaster.sql,
      "CREATE UNIQUE INDEX idx_email ON products (email) WHERE email != ''",
      'Recreated idx_email SQL should reflect updated unique and where clause'
    )

    // Verify uniqueness is actually enforced by SQLite
    sqlite.prepare("INSERT INTO products (id, email) VALUES ('1', 'a@example.com')").run()
    assert.throws(
      () => sqlite.prepare("INSERT INTO products (id, email) VALUES ('2', 'a@example.com')").run(),
      /UNIQUE constraint failed/,
      'Recreated unique index should enforce uniqueness in SQLite'
    )

    // Step 5b: Modify ONLY the where predicate (keeping unique=1 and partial=1 unchanged)
    // and modify ONLY columns on a custom-named composite index — exercises sqlite_master SQL diffing
    // independently of PRAGMA index_list metadata fallback
    Product.properties.email.index = {
      unique: true,
      where: "email != '' AND email LIKE '%@%'",
      name: 'idx_email',
    }
    Product.indexes = [{ columns: ['categoryId', 'name'], name: 'idx_custom_comp' }]
    await new Migrations(d1Adapter, [Product]).run()

    const updatedEmailMaster = sqlite
      .prepare("SELECT sql FROM sqlite_master WHERE type = 'index' AND name = 'idx_email'")
      .get()
    assert.strictEqual(
      updatedEmailMaster.sql,
      "CREATE UNIQUE INDEX idx_email ON products (email) WHERE email != '' AND email LIKE '%@%'",
      'Changing only the where clause should recreate idx_email via sqlite_master SQL diffing'
    )

    Product.indexes = [{ columns: ['categoryId', 'price'], name: 'idx_custom_comp' }]
    await new Migrations(d1Adapter, [Product]).run()

    const updatedCompMaster = sqlite
      .prepare("SELECT sql FROM sqlite_master WHERE type = 'index' AND name = 'idx_custom_comp'")
      .get()
    assert.strictEqual(
      updatedCompMaster.sql,
      'CREATE INDEX idx_custom_comp ON products (categoryId, price)',
      'Changing only columns on a custom-named composite index should recreate it via sqlite_master SQL diffing'
    )

    // Step 6: Remove ALL indexes — only PK autoindex should remain
    delete Product.properties.price.index
    delete Product.properties.email.index
    delete Product.properties.data.brand.index
    Product.indexes = []
    await new Migrations(d1Adapter, [Product]).run()

    assert.deepStrictEqual(getUserIndexes(), [], 'All user-created indexes should be dropped')
    assert(
      sqlite
        .prepare('PRAGMA index_list("products")')
        .all()
        .some((i) => i.origin === 'pk'),
      'Primary key autoindex should still remain when all user indexes are removed'
    )

    // Step 7: Fast-path skip on subsequent run with identical schema
    executedSql.length = 0
    await new Migrations(d1Adapter, [Product]).run()
    assert.strictEqual(executedSql.length, 0, 'Matching schemaHash should skip all DDL after dropping indexes')

    // Test 10: Real SQLite end-to-end column dropping via `drop: true`
    const getColumnNames = (table) =>
      sqlite
        .prepare(`PRAGMA table_info("${table}")`)
        .all()
        .map((c) => c.name)
        .sort()

    const getTableUserIndexes = (table) =>
      sqlite
        .prepare(`PRAGMA index_list("${table}")`)
        .all()
        .filter((i) => i.origin === 'c')
        .map((i) => i.name)
        .sort()

    // 10a. Fresh DB skips `drop: true` columns cleanly without creating or dropping them
    class Account {
      static properties = {
        id: { type: String, primaryKey: true },
        name: { type: String },
        legacyCode: { type: String, drop: true },
        legacyTag: { type: String, index: true },
        meta: {
          type: Object,
          tag: { type: String, index: true },
        },
        keepMe: { type: String, index: true },
      }
    }

    executedSql.length = 0
    await new Migrations(d1Adapter, [Account]).run()
    assert.deepStrictEqual(
      getColumnNames('accounts'),
      ['id', 'keepMe', 'legacyTag', 'meta', 'name'],
      'Fresh table should omit properties marked drop: true'
    )
    assert(
      !executedSql.some((s) => s.includes('DROP COLUMN')),
      'Fresh table creation should not run DROP COLUMN for drop: true properties'
    )
    assert.deepStrictEqual(getTableUserIndexes('accounts'), [
      'accounts_keepMe_idx',
      'accounts_legacyTag_idx',
      'accounts_meta_tag_idx',
    ])

    // 10b. Marking indexed regular & JSON columns with `drop: true` drops their indexes first, then drops the columns
    Account.properties.legacyTag.drop = true
    Account.properties.meta.drop = true
    await new Migrations(d1Adapter, [Account]).run()

    assert.deepStrictEqual(
      getColumnNames('accounts'),
      ['id', 'keepMe', 'name'],
      'Columns marked drop: true should be dropped from SQLite'
    )
    assert.deepStrictEqual(
      getTableUserIndexes('accounts'),
      ['accounts_keepMe_idx'],
      'Indexes on dropped columns (including JSON sub-field indexes) should be dropped'
    )

    // 10c. Removing a property WITHOUT `drop: true` drops its index but preserves the column
    delete Account.properties.keepMe
    await new Migrations(d1Adapter, [Account]).run()

    assert.deepStrictEqual(
      getColumnNames('accounts'),
      ['id', 'keepMe', 'name'],
      'Removing a property without drop: true must preserve the column'
    )
    assert.deepStrictEqual(
      getTableUserIndexes('accounts'),
      [],
      'Removing a property without drop: true should still drop its index'
    )

    // 10d. Re-running with `drop: true` still present while adding another column is idempotent
    executedSql.length = 0
    Account.properties.plan = { type: String }
    await new Migrations(d1Adapter, [Account]).run()

    assert.deepStrictEqual(getColumnNames('accounts'), ['id', 'keepMe', 'name', 'plan'])
    assert(
      !executedSql.some((s) => s.includes('DROP COLUMN')),
      'Already-dropped columns with drop: true should be a no-op on subsequent migrations'
    )

    // 10e. Deleting the `drop: true` entries after rollout updates schemaHash cleanly without errors
    delete Account.properties.legacyCode
    delete Account.properties.legacyTag
    delete Account.properties.meta
    await new Migrations(d1Adapter, [Account]).run()
    assert.deepStrictEqual(getColumnNames('accounts'), ['id', 'keepMe', 'name', 'plan'])

    // 10f. Creating a table with no active columns throws a clear error
    class EmptyModel {
      static properties = {
        removed: { type: String, drop: true },
      }
    }
    await assert.rejects(
      () => new Migrations(d1Adapter, [EmptyModel]).run(),
      /no active columns defined/,
      'Creating a table with only drop: true columns should throw a clear error'
    )
  }

  console.log('All unit tests passed successfully!')
}

runUnitTests().catch((err) => {
  console.error('Unit tests failed:', err)
  process.exit(1)
})
