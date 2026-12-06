const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const isUuid = (value) => UUID_RE.test(String(value || "").trim());

export const idOrLegacyWhere = (value) => {
  const token = String(value || "").trim();
  if (!token) return null;
  return isUuid(token) ? { OR: [{ id: token }, { legacyMongoId: token }] } : { legacyMongoId: token };
};
