/**
 * Unified SQLite / Cloudflare D1 migration library.
 * Supports declarative model classes and arbitrary data/schema migrations with content hashing.
 */
export class Migrations {
  constructor(db, items = []) {
    this.db = db
    this.classes = []
    this.arbitraryMigrations = []
    this.finished = null

    for (const item of items) {
      this.add(item)
    }
  }

  add(item) {
    if (isModelClass(item)) {
      this.classes.push(item)
    } else {
      this.arbitraryMigrations.push(item)
    }
  }

  addMigration(migration) {
    this.arbitraryMigrations.push(migration)
  }

  async run() {
    // Ensure it only runs once per instance
    if (this.finished) return this.finished
    this.finished = this.runInternal()
    return await this.finished
  }

  async runInternal() {
    console.log('Running migrations...')

    let schemaHash
    try {
      schemaHash = await this.computeSchemaHash()
    } catch (hashErr) {
      console.error(`[migrations] Failed to compute schema hash: ${hashErr.message}`)
    }

    if (schemaHash) {
      try {
        let storedHash = await this.db
          .prepare(`SELECT value FROM _migration_meta WHERE key = 'schemaHash'`)
          .first('value')
        // Backward compatibility check for snake_case
        if (!storedHash) {
          storedHash = await this.db
            .prepare(`SELECT value FROM _migration_meta WHERE key = 'schema_hash'`)
            .first('value')
        }
        if (storedHash === schemaHash) {
          console.log(`[migrations] Schema hash matches (${schemaHash.slice(0, 8)}). Skipping migrations.`)
          return
        }
      } catch (err) {
        // If table doesn't exist or other error, run migrations as usual
        console.log(`[migrations] Meta table not found or error reading hash: ${err.message}. Running migrations.`)
      }
    }

    // Step 1: Sync tables and indexes for model classes
    if (this.classes.length > 0) {
      let r = await this.db.prepare('PRAGMA table_list').run()
      let tables = r.results || []

      for (const clz of this.classes) {
        let tableName = clz.table || toTableName(clz.name)
        let table = tables.find((t) => t.name === tableName)
        if (!table) {
          await this.createTable(tableName, clz)
        } else {
          await this.checkForChanges(tableName, clz)
        }
      }
    }

    // Step 2: Run unapplied arbitrary migrations
    await this.runArbitraryMigrations()

    // Step 3: Save the updated schemaHash
    if (schemaHash) {
      try {
        await this.db.prepare(`CREATE TABLE IF NOT EXISTS _migration_meta (key TEXT PRIMARY KEY, value TEXT)`).run()
        await this.db
          .prepare(`INSERT OR REPLACE INTO _migration_meta (key, value) VALUES ('schemaHash', ?)`)
          .bind(schemaHash)
          .run()
        console.log(`[migrations] Schema hash saved: ${schemaHash.slice(0, 8)}`)
      } catch (saveErr) {
        console.error(`[migrations] Failed to save schema hash: ${saveErr.message}`)
      }
    }

    console.log('migrations complete')
  }

  getAllArbitraryMigrations() {
    const list = []
    for (const clz of this.classes) {
      if (Array.isArray(clz.migrations)) {
        for (const m of clz.migrations) {
          list.push(m)
        }
      }
    }
    for (const m of this.arbitraryMigrations) {
      list.push(m)
    }
    return list
  }

  async runArbitraryMigrations() {
    const arbitraryList = this.getAllArbitraryMigrations()
    if (arbitraryList.length === 0) return

    await this.db.prepare(`CREATE TABLE IF NOT EXISTS _migrations (id TEXT PRIMARY KEY, hash TEXT, appliedAt TEXT)`).run()

    const applied = new Map()
    try {
      const res = await this.db.prepare(`SELECT id, hash FROM _migrations`).run()
      if (res && res.results) {
        for (const row of res.results) {
          applied.set(row.id, row.hash)
        }
      }
    } catch (err) {
      // Table might be freshly created or empty
    }

    for (const m of arbitraryList) {
      const { id, hash } = await getMigrationDetails(m)
      if (applied.has(id)) {
        continue
      }

      console.log(`[migrations] Running arbitrary migration: ${id}`)
      await executeArbitraryMigration(this.db, m)

      await this.db
        .prepare(`INSERT INTO _migrations (id, hash, appliedAt) VALUES (?, ?, datetime('now'))`)
        .bind(id, hash)
        .run()
      applied.set(id, hash)
    }
  }

  async computeSchemaHash() {
    // 1. Sort classes by their table name or class name to ensure class registration order doesn't affect the hash
    const sortedClasses = [...this.classes].sort((a, b) => {
      const nameA = a.table || a.name || ''
      const nameB = b.table || b.name || ''
      return nameA.localeCompare(nameB)
    })

    const schemaStrings = sortedClasses.map((clz) => {
      // Sort keys of the properties object to ensure property definition order doesn't affect the hash
      const props = clz.properties
        ? JSON.stringify(sortKeys(clz.properties), (key, value) => {
            if (typeof value === 'function') {
              return value.name || value.toString()
            }
            return value
          })
        : ''

      // Sort index configurations to ensure index declaration order doesn't affect the hash
      const indexes = clz.indexes
        ? JSON.stringify(
            clz.indexes
              .map((idx) => {
                if (Array.isArray(idx)) {
                  return idx
                } else if (idx && typeof idx === 'object') {
                  return Object.keys(idx)
                    .sort()
                    .reduce((acc, k) => {
                      acc[k] = idx[k]
                      return acc
                    }, {})
                }
                return idx
              })
              .map((idx) => JSON.stringify(idx))
              .sort()
              .map((str) => JSON.parse(str))
          )
        : ''

      const classMigrations = Array.isArray(clz.migrations)
        ? JSON.stringify(
            clz.migrations.map((m) => {
              if (typeof m === 'string') return m
              if (typeof m === 'function') return m.name || m.toString()
              if (typeof m === 'object' && m !== null) {
                return { id: m.id || m.name, sql: m.sql || (typeof m.up === 'function' ? m.up.toString() : m.up) }
              }
              return String(m)
            })
          )
        : ''

      return `${clz.table || clz.name}:${props}:${indexes}:${classMigrations}`
    })

    const arbitraryStrings = this.arbitraryMigrations.map((m) => {
      if (typeof m === 'string') return `migration:${m}`
      if (typeof m === 'function') return `migration:${m.name || m.toString()}`
      if (typeof m === 'object' && m !== null) {
        return `migration:${m.id || m.name || ''}:${m.sql || (typeof m.up === 'function' ? m.up.toString() : m.up) || ''}`
      }
      return `migration:${String(m)}`
    })

    const combinedSchema = [...schemaStrings, ...arbitraryStrings].join('\n')
    return await hashString(combinedSchema)
  }

  async createTable(tableName, clz) {
    console.log(`CREATING TABLE ${tableName}`)
    const colDefs = []
    if (clz.properties) {
      for (const propName in clz.properties) {
        const prop = clz.properties[propName]
        if (!prop || prop.drop) continue
        let colDef = `${propName} ${this.toSQLiteType(prop.type)}`
        if (prop.primaryKey) colDef += ' PRIMARY KEY'
        colDefs.push(colDef)
      }
    }
    if (colDefs.length === 0) {
      throw new Error(`Cannot create table ${tableName}: no active columns defined`)
    }
    const stmt = `CREATE TABLE ${tableName} (${colDefs.join(',')})`
    console.log(stmt)
    await this.db.prepare(stmt).run()
    await this.checkForIndexes(tableName, clz)
  }

  async checkForChanges(tableName, clz) {
    // Check if any properties changed and do alter tables if so
    const r = await this.db.prepare(`PRAGMA table_info("${tableName}")`).run()
    const columns = r.results || []
    const columnsToDrop = []

    if (clz.properties) {
      for (const propName in clz.properties) {
        const prop = clz.properties[propName]
        if (!prop) continue
        const col = columns.find((c) => c.name === propName)
        if (prop.drop) {
          if (col) {
            columnsToDrop.push(propName)
          }
          continue
        }
        if (!col) {
          let stmt = `ALTER TABLE ${tableName} ADD COLUMN `
          stmt += `${propName} ${this.toSQLiteType(prop.type)}`
          if (prop.primaryKey) stmt += ' PRIMARY KEY'
          console.log(stmt)
          await this.db.prepare(stmt).run()
        }
      }
    }

    // Sync indexes before dropping columns so SQLite allows dropping columns whose indexes were removed
    await this.checkForIndexes(tableName, clz)

    for (const colName of columnsToDrop) {
      await this.dropColumn(tableName, colName)
    }
  }

  async dropColumn(tableName, colName) {
    const safeTable = `"${tableName.replace(/"/g, '""')}"`
    const safeCol = `"${colName.replace(/"/g, '""')}"`
    const stmt = `ALTER TABLE ${safeTable} DROP COLUMN ${safeCol}`
    console.log('dropping column', stmt)
    const dr = await this.db.prepare(stmt).run()
    console.log('COLUMN DROPPED', dr)
  }

  async checkForIndexes(tableName, clz) {
    const declared = this.getDeclaredIndexes(tableName, clz)

    const idxRes = await this.db.prepare(`PRAGMA index_list("${tableName}")`).run()
    const existingIndexes = idxRes.results || []

    // Fetch existing index SQL definitions from sqlite_master to detect definition changes
    // (e.g., unique, where clause, or columns changed under the same index name)
    const existingSqlByName = new Map()
    const hasRetainedIndexes = existingIndexes.some((i) => isDroppableIndex(i) && declared.has(i.name))
    if (hasRetainedIndexes) {
      try {
        const masterRes = await this.db
          .prepare(`SELECT name, sql FROM sqlite_master WHERE type = 'index' AND tbl_name = ? COLLATE NOCASE`)
          .bind(tableName)
          .run()
        for (const row of masterRes?.results || []) {
          if (row.name && row.sql) {
            existingSqlByName.set(row.name, row.sql)
          }
        }
      } catch (err) {
        // Gracefully fall back if sqlite_master is unavailable (e.g. minimal mock DBs)
        console.warn(
          `[migrations] Failed to query sqlite_master for ${tableName}, falling back to index_list metadata:`,
          err?.message || err
        )
      }
    }

    const existingByName = new Map()
    for (const existing of existingIndexes) {
      existingByName.set(existing.name, existing)
    }

    // 1. Drop any user-created index on this table that is no longer declared on the model
    for (const existing of existingIndexes) {
      if (!isDroppableIndex(existing)) continue
      if (!declared.has(existing.name)) {
        await this.dropIndex(existing.name)
        existingByName.delete(existing.name)
      }
    }

    // 2. Create missing indexes, and recreate indexes whose definition changed
    for (const [indexName, def] of declared) {
      const existing = existingByName.get(indexName)
      if (existing) {
        const existingSql = existingSqlByName.get(indexName)
        const definitionChanged = existingSql
          ? normalizeIndexSql(existingSql) !== normalizeIndexSql(def.createStmt)
          : hasIndexMetadataMismatch(existing, def)

        if (!definitionChanged) {
          continue
        }

        if (!isDroppableIndex(existing)) {
          continue
        }

        console.log(`${def.kind} definition changed, dropping to recreate:`, indexName)
        await this.dropIndex(indexName)
      }

      console.log(`${def.kind} does not exist, creating it`, def.createStmt)
      const dr = await this.db.prepare(def.createStmt).run()
      console.log(`${def.kind.toUpperCase()} CREATED`, dr)
    }
  }

  async dropIndex(indexName) {
    const safeName = `"${indexName.replace(/"/g, '""')}"`
    const stmt = `DROP INDEX IF EXISTS ${safeName}`
    console.log('dropping index', stmt)
    const dr = await this.db.prepare(stmt).run()
    console.log('INDEX DROPPED', dr)
  }

  getDeclaredIndexes(tableName, clz) {
    const declared = new Map()
    if (clz.properties) {
      for (const propName in clz.properties) {
        const prop = clz.properties[propName]
        if (!prop || typeof prop !== 'object' || prop.drop) continue
        if (prop.index) {
          const def = this.buildPropertyIndexDef(tableName, propName, prop)
          declared.set(def.name, def)
        }
        this.collectSubFieldIndexes(tableName, propName, prop, [], declared)
      }
    }
    if (clz.indexes) {
      for (const indexDef of clz.indexes) {
        const def = this.buildCompositeIndexDef(tableName, indexDef)
        if (def) {
          declared.set(def.name, def)
        }
      }
    }
    return declared
  }

  collectSubFieldIndexes(tableName, colName, prop, path = [], declared = new Map()) {
    if (!prop || typeof prop !== 'object') return
    const reservedKeys = ['type', 'primaryKey', 'index', 'parse', 'default', 'drop']
    for (const key in prop) {
      if (reservedKeys.includes(key)) continue
      const subProp = prop[key]
      if (!subProp || typeof subProp !== 'object' || subProp.drop) continue

      const currentPath = [...path, key]
      if (subProp.index) {
        const def = this.buildJsonIndexDef(tableName, colName, currentPath, subProp)
        declared.set(def.name, def)
      }
      this.collectSubFieldIndexes(tableName, colName, subProp, currentPath, declared)
    }
  }

  buildJsonIndexDef(tableName, colName, path, prop) {
    const { sort, where, customName, unique } = parsePropertyIndexOptions(prop.index)

    const jsonPath = path.join('.')
    const pathSuffix = path.join('_')
    const indexSuffix = sort ? `_${sort}` : ''
    const indexName = customName || `${tableName}_${colName}_${pathSuffix}${indexSuffix}_idx`
    let colExpr = `json_extract(${colName}, '$.${jsonPath}')`
    if (sort) colExpr += ` ${sort}`
    const whereClause = where ? ` WHERE ${where}` : ''
    const createStmt = `CREATE${unique ? ' UNIQUE' : ''} INDEX IF NOT EXISTS ${indexName} ON ${tableName} (${colExpr})${whereClause}`
    return { name: indexName, createStmt, unique, where, kind: 'json index' }
  }

  buildCompositeIndexDef(tableName, indexDef) {
    let columns = []
    let unique = false
    let where = ''
    let customName = null
    if (Array.isArray(indexDef)) {
      columns = indexDef
    } else if (indexDef && typeof indexDef === 'object') {
      columns = indexDef.columns
      unique = Boolean(indexDef.unique)
      where = indexDef.where || ''
      customName = indexDef.name || null
    }
    if (!columns || columns.length === 0) return null

    const cleanCols = columns.map((col) => col.trim().replace(/[^\w]+/g, '_'))
    const indexName = customName || `${tableName}_${cleanCols.join('_')}_idx`
    const sqlCols = columns.map((col) => {
      col = col.trim()
      const parts = col.split(/\s+/)
      let field = parts[0]
      const sort = parts.slice(1).join(' ')
      if (field.includes('.') && !field.includes('(')) {
        const dotParts = field.split('.')
        const root = dotParts[0]
        const path = dotParts.slice(1).join('.')
        field = `json_extract(${root}, '$.${path}')`
      }
      return sort ? `${field} ${sort}` : field
    })
    const whereClause = where ? ` WHERE ${where}` : ''
    const createStmt = `CREATE${unique ? ' UNIQUE' : ''} INDEX IF NOT EXISTS ${indexName} ON ${tableName} (${sqlCols.join(', ')})${whereClause}`
    return { name: indexName, createStmt, unique, where, kind: 'composite index' }
  }

  buildPropertyIndexDef(tableName, propName, prop) {
    const { sort, where, customName, unique } = parsePropertyIndexOptions(prop.index)

    const indexSuffix = sort ? `_${sort}` : ''
    const indexName = customName || `${tableName}_${propName}${indexSuffix}_idx`
    const columnWithSort = sort ? `${propName} ${sort}` : propName
    const whereClause = where ? ` WHERE ${where}` : ''
    const createStmt = `CREATE${unique ? ' UNIQUE' : ''} INDEX IF NOT EXISTS ${indexName} ON ${tableName} (${columnWithSort})${whereClause}`
    return { name: indexName, createStmt, unique, where, kind: 'index' }
  }

  toSQLiteType(type) {
    switch (type) {
      case String:
        return 'TEXT'
      case Number:
        return 'NUMERIC'
      case Boolean:
        return 'INTEGER'
      case Date:
        return 'TEXT'
      case BigInt:
        return 'TEXT'
      case Object:
        return 'TEXT'
      case Array:
        return 'TEXT'
      default:
        return 'TEXT'
    }
  }
}

// Aliases and utilities
export { Migrations as ClassMigrations }

export function toTableName(str) {
  return pluralize(toCamelCase(str))
}

function toCamelCase(str) {
  return str.charAt(0).toLowerCase() + str.slice(1)
}

function pluralize(str) {
  return str + 's'
}

function sortKeys(obj) {
  if (obj === null || typeof obj !== 'object' || Array.isArray(obj)) {
    return obj
  }
  return Object.keys(obj)
    .sort()
    .reduce((acc, key) => {
      acc[key] = sortKeys(obj[key])
      return acc
    }, {})
}

function isModelClass(item) {
  if (!item) return false
  if (typeof item === 'function') {
    return Boolean(item.properties || item.indexes || item.table)
  }
  return false
}

async function hashString(str) {
  const cryptoObj = typeof crypto !== 'undefined' ? crypto : globalThis.crypto
  const msgBuffer = new TextEncoder().encode(str)
  const hashBuffer = await cryptoObj.subtle.digest('SHA-256', msgBuffer)
  const hashArray = Array.from(new Uint8Array(hashBuffer))
  return hashArray.map((b) => b.toString(16).padStart(2, '0')).join('')
}

async function getMigrationDetails(m) {
  let id = null
  let content = ''

  if (typeof m === 'string') {
    content = m.trim()
  } else if (typeof m === 'function') {
    id = m.name || null
    content = m.toString()
  } else if (typeof m === 'object' && m !== null) {
    id = m.id || m.name || null
    content = (m.sql || (typeof m.up === 'function' ? m.up.toString() : m.up) || id || '').trim()
  }

  const hash = await hashString(content || id || '')
  if (!id) {
    id = hash
  }

  return { id, hash, content }
}

function parsePropertyIndexOptions(indexOpt) {
  let sort = ''
  let where = ''
  let customName = null
  let unique = false
  if (indexOpt && typeof indexOpt === 'object') {
    if (indexOpt.sort) sort = indexOpt.sort.toUpperCase()
    if (indexOpt.where) where = indexOpt.where
    if (indexOpt.name) customName = indexOpt.name
    if (indexOpt.unique) unique = true
  } else if (typeof indexOpt === 'string' && ['asc', 'desc'].includes(indexOpt.toLowerCase())) {
    sort = indexOpt.toUpperCase()
  }
  return { sort, where, customName, unique }
}

function isDroppableIndex(indexInfo) {
  if (!indexInfo || !indexInfo.name) return false
  // Never drop SQLite autoindexes created by PRIMARY KEY or UNIQUE constraints
  if (indexInfo.name.startsWith('sqlite_autoindex_')) return false
  // In SQLite PRAGMA index_list, origin 'c' = CREATE INDEX, 'u' = UNIQUE constraint, 'pk' = PRIMARY KEY
  if (indexInfo.origin && indexInfo.origin !== 'c') return false
  return true
}

function normalizeIndexSql(sql) {
  return sql
    .trim()
    .replace(/^CREATE(?:\s+(UNIQUE))?\s+INDEX\s+IF\s+NOT\s+EXISTS\s+/i, (_, unique) =>
      unique ? 'CREATE UNIQUE INDEX ' : 'CREATE INDEX '
    )
}

function hasIndexMetadataMismatch(existing, def) {
  if (typeof existing.unique === 'number' && Boolean(existing.unique) !== Boolean(def.unique)) {
    return true
  }
  if (typeof existing.partial === 'number' && Boolean(existing.partial) !== Boolean(def.where)) {
    return true
  }
  return false
}

async function executeArbitraryMigration(db, m) {
  if (typeof m === 'string') {
    await db.prepare(m).run()
  } else if (typeof m === 'function') {
    await m(db)
  } else if (typeof m === 'object' && m !== null) {
    if (typeof m.up === 'function') {
      await m.up(db)
    } else if (typeof m.up === 'string') {
      await db.prepare(m.up).run()
    } else if (typeof m.sql === 'string') {
      await db.prepare(m.sql).run()
    } else {
      throw new Error(`Invalid migration object: must contain 'up' or 'sql'`)
    }
  }
}
