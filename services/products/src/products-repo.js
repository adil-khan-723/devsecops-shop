// Database access for products. The only file that contains SQL.
//
// Every value goes in as a parameter ($1, $2 ...), never pasted into the SQL
// text. Postgres receives the query and the values separately, so input like
// "'; DROP TABLE products; --" is just a strange search term, not SQL.

const COLUMNS = 'id, name, description, price_cents, currency';

// Sort order. Plain `ORDER BY name` uses the database's collation, which comes
// from the operating system's locale (en_US here: it ignores spaces and
// hyphens, so "USB-C" sorts before "USB M"). That can differ between the local
// container, RDS and future OS versions. Byte order ("C") on the lower-cased
// name is the same everywhere and still case-insensitive. id breaks ties.
const ORDER = 'ORDER BY lower(name) COLLATE "C", id';

// The most products one response returns (the contract's maxItems). The
// catalog is small, but without a cap one request reads the whole table, however
// big it gets (OWASP API4: unrestricted resource consumption). Pagination would
// be the next step if the catalog ever grows past this.
export const MAX_PRODUCTS = 100;

export function productsRepo(pool) {
  return {
    /** Products sorted by name (at most MAX_PRODUCTS), optionally only those whose name contains `q` (case-insensitive). */
    async list({ q } = {}) {
      const { rows } = q
        ? await pool.query(
            `SELECT ${COLUMNS} FROM products WHERE name ILIKE $1 ESCAPE '\\' ${ORDER} LIMIT $2`,
            [`%${escapeLike(q)}%`, MAX_PRODUCTS],
          )
        : await pool.query(`SELECT ${COLUMNS} FROM products ${ORDER} LIMIT $1`, [MAX_PRODUCTS]);
      return rows.map(toProduct);
    },

    /** One product, or null if there is none with this ID. */
    async get(id) {
      const { rows } = await pool.query(`SELECT ${COLUMNS} FROM products WHERE id = $1`, [id]);
      return rows.length ? toProduct(rows[0]) : null;
    },

    /**
     * Adds a product. If the ID is taken, Postgres rejects the INSERT with
     * error code 23505 (unique_violation): the primary key decides, so two
     * admins adding the same ID at the same moment can't both succeed.
     */
    async create({ id, name, description, priceCents }) {
      const { rows } = await pool.query(
        `INSERT INTO products (id, name, description, price_cents) VALUES ($1, $2, $3, $4) RETURNING ${COLUMNS}`,
        [id, name, description, priceCents],
      );
      return toProduct(rows[0]);
    },
  };
}

export const UNIQUE_VIOLATION = '23505';

// In LIKE patterns, % means "anything" and _ means "any one character". Escape
// them (and the escape character itself) so a search for "50%" finds "50%".
function escapeLike(s) {
  return s.replace(/[\\%_]/g, (c) => `\\${c}`);
}

// Database row (snake_case) -> API object (camelCase, per the contract).
function toProduct(row) {
  return {
    id: row.id,
    name: row.name,
    description: row.description,
    // node-postgres returns bigint as a *string*, because JavaScript numbers
    // lose precision above 2^53. Prices are capped at 100,000,000 by a CHECK
    // constraint, so converting is safe.
    priceCents: Number(row.price_cents),
    currency: row.currency,
  };
}
