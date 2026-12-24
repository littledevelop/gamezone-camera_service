const crypto = require("crypto");

const isValidLocalToken = (expectedToken, providedToken) => {
    if (
        typeof expectedToken !== "string" ||
        !expectedToken ||
        typeof providedToken !== "string"
    ) {
        return false;
    }

    const expected = Buffer.from(expectedToken);
    const provided = Buffer.from(providedToken);

    return expected.length === provided.length &&
        crypto.timingSafeEqual(expected, provided);
};

module.exports = { isValidLocalToken };
