'use strict';

// See api/inbound/resend.js for why this file exists. The bank's routes go
// five segments deep at the client services desk -
// /api/bank/admin/desk/enquiries/:id/status - so there is one of these per
// depth. test/api.test.js checks that every registered route still has one.

module.exports = require('../../../../../../src/api-app');
