// Last line of defence for every API response: a password hash is never sent out, even if a query includes a whole
// user record by mistake. Used as Express's JSON replacer.
const HASH = /^\$2[abxy]\$\d{2}\$[./A-Za-z0-9]{53}$/;

module.exports = (key, value) => (typeof value === 'string' && value.length === 60 && HASH.test(value) ? undefined : value);
