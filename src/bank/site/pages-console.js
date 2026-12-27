'use strict';

/**
 * The staff console: one page, a tab per job.
 *
 * Kept on a single page on purpose. The work here is interleaved - a held
 * transfer sends you to the customer, the customer sends you to their
 * documents, the documents send you back to the transfer - and a page load
 * between each step is what makes a console tiring to use.
 */

const { appPage, icon, dateField } = require('./layout');
const { BANK, PRODUCTS, US_STATES, CATEGORIES, TRANSACTION_METHODS, REJECTION_REASONS, DOCUMENT_KINDS } = require('../constants');

const option = (value, label) => `<option value="${value}">${label || value}</option>`;

const content = `
        <!-- ---------------------------------------------------- overview -- -->
        <section data-panel="overview">
          <div class="hs-setup-banner rf-hide" data-setup-banner></div>
          <h2 class="hs-section-title">Needs your attention</h2>
          <div class="hs-attn rf-mb" data-attention>
            <div class="rf-skel" style="height:92px"></div><div class="rf-skel" style="height:92px"></div><div class="rf-skel" style="height:92px"></div><div class="rf-skel" style="height:92px"></div><div class="rf-skel" style="height:92px"></div>
          </div>
          <h2 class="hs-section-title">The bank today</h2>
          <div class="rf-grid cols-4 rf-mb" data-stats></div>
          <div class="rf-grid side">
            <section class="rf-card">
              <div class="rf-card-head"><h3>Waiting for a decision</h3><div class="rf-card-actions"><button class="rf-btn ghost sm" data-goto="queue">Open the queue</button></div></div>
              <div class="rf-table-wrap">
                <table class="rf-table">
                  <thead><tr><th>Customer</th><th>Type</th><th>Recipient</th><th class="num">Amount</th><th>Submitted</th></tr></thead>
                  <tbody data-queue-preview><tr><td colspan="5" class="rf-center rf-muted">Loading&hellip;</td></tr></tbody>
                </table>
              </div>
            </section>
            <div class="rf-stack">
              <section class="rf-card">
                <div class="rf-card-head"><h3>Latest activity</h3></div>
                <ul class="rf-list" data-activity-preview><li class="rf-muted rf-small">Loading&hellip;</li></ul>
              </section>
              <section class="rf-card">
                <div class="rf-card-head"><h3>Newest customers</h3></div>
                <ul class="rf-list" data-new-customers><li class="rf-muted rf-small">Loading&hellip;</li></ul>
              </section>
            </div>
          </div>
        </section>

        <!-- --------------------------------------------------- customers -- -->
        <section data-panel="customers" hidden>
          <section class="rf-card rf-mb">
            <div class="rf-card-body tight">
              <form class="rf-inline" data-customer-filters>
                <input class="rf-input" name="q" placeholder="Name, email, customer number, last 4 of SSN" style="max-width:340px" />
                <select class="rf-select" name="status" style="width:auto"><option value="">Any status</option>${['active', 'suspended', 'pending', 'closed'].map((s) => option(s)).join('')}</select>
                <select class="rf-select" name="kyc" style="width:auto"><option value="">Any KYC</option>${['pending', 'review', 'verified', 'rejected'].map((s) => option(s)).join('')}</select>
                <select class="rf-select" name="role" style="width:auto"><option value="">Customers and staff</option><option value="customer">Customers</option><option value="admin">Staff</option></select>
                <button class="rf-btn sm" type="submit">Search</button>
              </form>
            </div>
          </section>
          <section class="rf-card">
            <div class="rf-card-head"><h3>Customers</h3><div class="rf-card-actions rf-small rf-muted" data-customer-count></div></div>
            <div class="rf-table-wrap">
              <table class="rf-table">
                <thead><tr><th>Customer</th><th>Customer no.</th><th>Status</th><th>KYC</th><th class="num">Accounts</th><th class="num">Relationship</th><th>Joined</th></tr></thead>
                <tbody data-customers><tr><td colspan="7" class="rf-center rf-muted">Loading&hellip;</td></tr></tbody>
              </table>
            </div>
          </section>
        </section>

        <!-- ---------------------------------------------------- register -- -->
        <section data-panel="register" hidden>
          <form id="rf-register-form" novalidate>
            <div class="rf-grid side">
              <div class="rf-stack">
                <section class="rf-card">
                  <div class="rf-card-head"><h3>Who they are</h3></div>
                  <div class="rf-card-body">
                    <div class="rf-row three">
                      <div class="rf-field"><label for="r-first">First name</label><input class="rf-input" id="r-first" name="firstName" required /></div>
                      <div class="rf-field"><label for="r-middle">Middle</label><input class="rf-input" id="r-middle" name="middleName" /></div>
                      <div class="rf-field"><label for="r-last">Last name</label><input class="rf-input" id="r-last" name="lastName" required /></div>
                    </div>
                    <div class="rf-row">
                      ${dateField({ id: 'r-dob', name: 'dateOfBirth', label: 'Date of birth', from: -130, to: 0 })}
                      <div class="rf-field"><label for="r-ssn">Social Security number</label><input class="rf-input mono" id="r-ssn" name="ssn" placeholder="000-00-0000" maxlength="11" /></div>
                    </div>
                    <div class="rf-row">
                      <div class="rf-field"><label for="r-email">Email (their username)</label><input class="rf-input" type="email" id="r-email" name="email" required /></div>
                      <div class="rf-field"><label for="r-phone">Phone</label><input class="rf-input" id="r-phone" name="phone" /></div>
                    </div>
                    <div class="rf-row">
                      <div class="rf-field"><label for="r-citizenship">Citizenship</label><input class="rf-input" id="r-citizenship" name="citizenship" value="US" /></div>
                      <div class="rf-field"><label for="r-tax">Tax ID type</label><select class="rf-select" id="r-tax" name="taxIdType">${['SSN', 'ITIN', 'EIN'].map((t) => option(t)).join('')}</select></div>
                    </div>
                  </div>
                </section>

                <section class="rf-card">
                  <div class="rf-card-head"><h3>Where they live</h3></div>
                  <div class="rf-card-body">
                    <div class="rf-field"><label for="r-addr1">Street address</label><input class="rf-input" id="r-addr1" name="addressLine1" /></div>
                    <div class="rf-field"><label for="r-addr2">Apartment, suite</label><input class="rf-input" id="r-addr2" name="addressLine2" /></div>
                    <div class="rf-row three">
                      <div class="rf-field"><label for="r-city">City</label><input class="rf-input" id="r-city" name="city" /></div>
                      <div class="rf-field"><label for="r-state">State</label><select class="rf-select" id="r-state" name="state">${US_STATES.map((s) => option(s)).join('')}</select></div>
                      <div class="rf-field"><label for="r-zip">ZIP</label><input class="rf-input mono" id="r-zip" name="postalCode" maxlength="10" /></div>
                    </div>
                  </div>
                </section>

                <section class="rf-card">
                  <div class="rf-card-head"><h3>Identity and income</h3></div>
                  <div class="rf-card-body">
                    <div class="rf-row">
                      <div class="rf-field"><label for="r-id-type">ID document</label><select class="rf-select" id="r-id-type" name="idType">${['Driver’s license', 'State ID', 'Passport', 'Military ID'].map((t) => option(t)).join('')}</select></div>
                      <div class="rf-field"><label for="r-id-number">ID number</label><input class="rf-input mono" id="r-id-number" name="idNumber" /></div>
                    </div>
                    <div class="rf-row">
                      <div class="rf-field"><label for="r-id-state">Issuing state</label><select class="rf-select" id="r-id-state" name="idState">${US_STATES.map((s) => option(s)).join('')}</select></div>
                      ${dateField({ id: 'r-id-expires', name: 'idExpires', label: 'Expires', from: -5, to: 20, order: 'asc' })}
                    </div>
                    <div class="rf-row">
                      <div class="rf-field"><label for="r-employment">Employment</label><select class="rf-select" id="r-employment" name="employmentStatus">${['Employed', 'Self-employed', 'Retired', 'Student', 'Not employed'].map((e) => option(e)).join('')}</select></div>
                      <div class="rf-field"><label for="r-employer">Employer</label><input class="rf-input" id="r-employer" name="employer" /></div>
                    </div>
                    <div class="rf-row">
                      <div class="rf-field"><label for="r-occupation">Occupation</label><input class="rf-input" id="r-occupation" name="occupation" /></div>
                      <div class="rf-field"><label for="r-income">Annual income</label><input class="rf-input" id="r-income" name="annualIncome" inputmode="decimal" placeholder="0.00" /></div>
                    </div>
                    <div class="rf-field"><label for="r-funds">Source of funds</label><input class="rf-input" id="r-funds" name="sourceOfFunds" placeholder="Salary, business income, inheritance" /></div>
                    <div class="rf-row four">
                      ${['avatar', 'id_front', 'id_back', 'proof_address'].map((kind) => `
                      <div class="rf-field">
                        <label>${(DOCUMENT_KINDS.find((k) => k.id === kind) || {}).label || kind}</label>
                        <label class="rf-card" style="display:block;padding:14px;text-align:center;cursor:pointer;border-style:dashed">
                          <input type="file" accept="image/*,application/pdf" data-doc="${kind}" hidden />
                          <span class="rf-small rf-muted" data-doc-preview="${kind}">Choose file</span>
                        </label>
                      </div>`).join('')}
                    </div>
                  </div>
                </section>
              </div>

              <div class="rf-stack">
                <section class="rf-card">
                  <div class="rf-card-head"><h3>Accounts to open</h3></div>
                  <div class="rf-card-body">
                    <div data-account-rows></div>
                    <button class="rf-btn ghost sm" type="button" data-add-account>${icon('plus', 14)} Add another account</button>
                  </div>
                </section>

                <section class="rf-card">
                  <div class="rf-card-head"><h3>Access</h3></div>
                  <div class="rf-card-body">
                    <div class="rf-field">
                      <label for="r-password">Temporary password</label>
                      <input class="rf-input mono" id="r-password" name="password" placeholder="Leave blank and we will generate one" />
                    </div>
                    <label class="rf-check"><input type="checkbox" name="mustChangePassword" checked /><span>Make them choose a new password at first sign-in</span></label>
                    <label class="rf-check"><input type="checkbox" name="twoFactorEnabled" checked /><span>Two-step verification on every sign-in</span></label>
                    <div class="rf-row">
                      <div class="rf-field"><label for="r-tier">Tier</label><select class="rf-select" id="r-tier" name="tier">${['Standard', 'Premier', 'Private'].map((t) => option(t)).join('')}</select></div>
                      <div class="rf-field"><label for="r-kyc">KYC status</label><select class="rf-select" id="r-kyc" name="kycStatus">${['pending', 'review', 'verified'].map((t) => option(t)).join('')}</select></div>
                    </div>
                    <div class="rf-field"><label for="r-notes">Internal notes</label><textarea class="rf-textarea" id="r-notes" name="notes" style="min-height:70px"></textarea></div>
                    <div class="rf-notice bad rf-hide" data-form-error></div>
                    <button class="rf-btn block" type="submit" data-submit>Register customer</button>
                    <p class="rf-small rf-muted rf-mt">A welcome email goes out with the customer number, the accounts opened and the temporary password.</p>
                  </div>
                </section>
              </div>
            </div>
          </form>
        </section>

        <!-- ------------------------------------------------------- queue -- -->
        <section data-panel="queue" hidden>
          <section class="rf-card">
            <div class="rf-card-head">
              <h3>Transfers</h3>
              <div class="rf-card-actions">
                <select class="rf-select" data-queue-status style="width:auto">
                  <option value="pending_review">In review</option>
                  <option value="">Everything</option>
                  <option value="pending_verification">Awaiting the customer&rsquo;s code</option>
                  <option value="scheduled">Scheduled</option>
                  <option value="completed">Completed</option>
                  <option value="rejected">Returned</option>
                </select>
                <button class="rf-btn ghost sm" data-run-scheduled>Run scheduled now</button>
              </div>
            </div>
            <div class="rf-table-wrap">
              <table class="rf-table">
                <thead><tr><th>Submitted</th><th>Customer</th><th>Type</th><th>Recipient</th><th>Confirmation</th><th>Status</th><th class="num">Amount</th><th></th></tr></thead>
                <tbody data-queue><tr><td colspan="8" class="rf-center rf-muted">Loading&hellip;</td></tr></tbody>
              </table>
            </div>
          </section>
        </section>

        <!-- ---------------------------------------------------- deposits -- -->
        <section data-panel="deposits" hidden>
          <section class="rf-card">
            <div class="rf-card-head"><h3>Mobile check deposits</h3></div>
            <div class="rf-table-wrap">
              <table class="rf-table">
                <thead><tr><th>Received</th><th>Customer</th><th>Reference</th><th>Check</th><th class="num">Amount</th><th>Status</th><th>Images</th><th></th></tr></thead>
                <tbody data-deposits><tr><td colspan="8" class="rf-center rf-muted">Loading&hellip;</td></tr></tbody>
              </table>
            </div>
          </section>
        </section>

        <!-- ------------------------------------------------------- cards -- -->
        <section data-panel="cards" hidden>
          <section class="rf-card">
            <div class="rf-card-head"><h3>Issued cards</h3></div>
            <div class="rf-table-wrap">
              <table class="rf-table">
                <thead><tr><th>Card</th><th>Customer</th><th>Type</th><th>Expires</th><th class="num">Daily limit</th><th>Status</th><th></th></tr></thead>
                <tbody data-cards><tr><td colspan="7" class="rf-center rf-muted">Loading&hellip;</td></tr></tbody>
              </table>
            </div>
          </section>
        </section>

        <!-- ---------------------------------------------------- messages -- -->
        <section data-panel="messages" hidden>
          <div class="rf-grid side-left">
            <section class="rf-card">
              <div class="rf-card-head"><h3>Conversations</h3></div>
              <ul class="rf-list" data-threads><li class="rf-muted rf-small">Loading&hellip;</li></ul>
            </section>
            <section class="rf-card">
              <div class="rf-card-head"><h3 data-thread-subject>Choose a conversation</h3></div>
              <div class="rf-card-body" data-thread><p class="rf-muted rf-small">Nothing selected.</p></div>
              <div class="rf-card-foot">
                <form id="rf-console-reply">
                  <div class="rf-field"><textarea class="rf-textarea" name="body" placeholder="Reply to the customer" required></textarea></div>
                  <button class="rf-btn" type="submit" data-submit>Send reply</button>
                </form>
              </div>
            </section>
          </div>
        </section>

        <!-- -------------------------------------------- website enquiries -- -->
        <section data-panel="enquiries" hidden>
          <div class="rf-grid side">
            <section class="rf-card">
              <div class="rf-card-head"><h3>Enquiries</h3><div class="rf-card-actions rf-small rf-muted" data-desk-count="enquiries"></div></div>
              <ul class="rf-list" data-desk-list="enquiries"><li class="rf-muted rf-small">Loading&hellip;</li></ul>
            </section>
            <section class="rf-card">
              <div class="rf-card-head"><h3 data-desk-title="enquiries">Choose an enquiry</h3></div>
              <div class="rf-card-body" data-desk-detail="enquiries"><p class="rf-muted rf-small">Nothing selected.</p></div>
            </section>
          </div>
        </section>

        <!-- -------------------------------------------- job applications -- -->
        <section data-panel="applications" hidden>
          <div class="rf-grid side">
            <section class="rf-card">
              <div class="rf-card-head"><h3>Applications</h3><div class="rf-card-actions rf-small rf-muted" data-desk-count="applications"></div></div>
              <ul class="rf-list" data-desk-list="applications"><li class="rf-muted rf-small">Loading&hellip;</li></ul>
            </section>
            <section class="rf-card">
              <div class="rf-card-head"><h3 data-desk-title="applications">Choose an application</h3></div>
              <div class="rf-card-body" data-desk-detail="applications"><p class="rf-muted rf-small">Nothing selected.</p></div>
            </section>
          </div>
        </section>

        <!-- -------------------------------------------------- live chat -- -->
        <section data-panel="chat" hidden>
          <div class="rf-grid side">
            <section class="rf-card">
              <div class="rf-card-head"><h3>Conversations</h3><div class="rf-card-actions rf-small rf-muted" data-desk-count="chat"></div></div>
              <ul class="rf-list" data-desk-list="chat"><li class="rf-muted rf-small">Loading&hellip;</li></ul>
            </section>
            <section class="rf-card">
              <div class="rf-card-head"><h3 data-desk-title="chat">Choose a conversation</h3></div>
              <div class="rf-card-body" data-desk-detail="chat"><p class="rf-muted rf-small">Nothing selected.</p></div>
              <div class="rf-card-foot">
                <form id="rf-desk-chat-reply">
                  <div class="rf-field"><textarea class="rf-textarea" name="body" placeholder="Reply to the visitor" required></textarea></div>
                  <button class="rf-btn" type="submit" data-submit>Send reply</button>
                </form>
              </div>
            </section>
          </div>
        </section>

        <!-- ---------------------------------------------------- mailbox -- -->
        <section data-panel="mail" hidden>
          <div class="rf-grid side">
            <section class="rf-card">
              <div class="rf-card-head"><h3>Mailbox</h3><div class="rf-card-actions rf-small rf-muted" data-desk-count="mail"></div></div>
              <ul class="rf-list" data-desk-list="mail"><li class="rf-muted rf-small">Loading&hellip;</li></ul>
            </section>
            <section class="rf-card">
              <div class="rf-card-head"><h3 data-desk-title="mail">Choose a thread</h3></div>
              <div class="rf-card-body" data-desk-detail="mail"><p class="rf-muted rf-small">Nothing selected.</p></div>
              <div class="rf-card-foot">
                <form id="rf-desk-mail-reply">
                  <div class="rf-field"><textarea class="rf-textarea" name="body" placeholder="Reply by email" required></textarea></div>
                  <button class="rf-btn" type="submit" data-submit>Send reply</button>
                </form>
              </div>
            </section>
          </div>
        </section>

        <!-- ------------------------------------------------------ alerts -- -->
        <section data-panel="alerts" hidden>
          <div class="rf-grid side">
            <section class="rf-card">
              <div class="rf-card-head">
                <h3>Alerts sent</h3>
                <div class="rf-card-actions">
                  <select class="rf-select" data-alert-status style="width:auto">
                    <option value="">Every alert</option>
                    <option value="sent">Delivered</option>
                    <option value="failed">Failed</option>
                    <option value="not_configured">Not sent (no mail provider)</option>
                  </select>
                </div>
              </div>
              <div class="rf-table-wrap">
                <table class="rf-table">
                  <thead><tr><th>When</th><th>Customer</th><th>Subject</th><th>Type</th><th>Delivery</th><th>Read</th></tr></thead>
                  <tbody data-alerts><tr><td colspan="6" class="rf-center rf-muted">Loading&hellip;</td></tr></tbody>
                </table>
              </div>
            </section>

            <section class="rf-card">
              <div class="rf-card-head"><h3>Send an email alert</h3></div>
              <div class="rf-card-body">
                <form id="rf-alert-form" novalidate>
                  <div class="rf-field">
                    <label for="al-audience">Send to</label>
                    <select class="rf-select" id="al-audience" name="audience">
                      <option value="one">One customer</option>
                      <option value="active">Every active customer</option>
                      <option value="all">Every customer</option>
                    </select>
                  </div>
                  <div class="rf-field" data-one-field>
                    <label for="al-customer">Customer</label>
                    <select class="rf-select" id="al-customer" name="userId"></select>
                  </div>
                  <div class="rf-field"><label for="al-subject">Subject</label><input class="rf-input" id="al-subject" name="subject" required /></div>
                  <div class="rf-field"><label for="al-intro">Opening line</label><input class="rf-input" id="al-intro" name="intro" /></div>
                  <div class="rf-field"><label for="al-body">Message</label><textarea class="rf-textarea" id="al-body" name="body" required></textarea></div>
                  <div class="rf-row">
                    <div class="rf-field"><label for="al-cta-label">Button label</label><input class="rf-input" id="al-cta-label" name="ctaLabel" /></div>
                    <div class="rf-field"><label for="al-cta-href">Button link</label><input class="rf-input" id="al-cta-href" name="ctaHref" /></div>
                  </div>
                  <label class="rf-check"><input type="checkbox" name="alsoMessage" checked /><span>Also put it in their secure inbox</span></label>
                  <div class="rf-notice rf-hide" data-mail-status></div>
                  <div class="rf-notice bad rf-hide" data-form-error></div>
                  <button class="rf-btn block" type="submit" data-submit>Send</button>
                </form>
              </div>
            </section>
          </div>
        </section>

        <!-- ---------------------------------------------------- disputes -- -->
        <section data-panel="disputes" hidden>
          <section class="rf-card">
            <div class="rf-card-head"><h3>Claims and disputes</h3></div>
            <div class="rf-table-wrap">
              <table class="rf-table">
                <thead><tr><th>Opened</th><th>Customer</th><th>Reference</th><th>Reason</th><th class="num">Amount</th><th>Status</th><th></th></tr></thead>
                <tbody data-disputes><tr><td colspan="7" class="rf-center rf-muted">Loading&hellip;</td></tr></tbody>
              </table>
            </div>
          </section>
        </section>

        <!-- ---------------------------------------------------- activity -- -->
        <section data-panel="activity" hidden>
          <section class="rf-card rf-mb">
            <div class="rf-card-body tight">
              <form class="rf-inline" data-activity-filters>
                <input class="rf-input" name="q" placeholder="Search actions, detail, email, IP" style="max-width:320px" />
                <select class="rf-select" name="category" style="width:auto"><option value="">Every category</option>${['security', 'money', 'account', 'admin'].map((c) => option(c)).join('')}</select>
                <select class="rf-select" name="severity" style="width:auto"><option value="">Any severity</option>${['info', 'notice', 'warning', 'critical'].map((c) => option(c)).join('')}</select>
                ${dateField({ id: 'al-from', name: 'from', label: 'From', from: -10, to: 0, wrapClass: 'rf-datefield' })}
                ${dateField({ id: 'al-to', name: 'to', label: 'To', from: -10, to: 0, wrapClass: 'rf-datefield' })}
                <button class="rf-btn sm" type="submit">Filter</button>
                <a class="rf-btn ghost sm" href="/api/bank/admin/activity/export">Export CSV</a>
              </form>
            </div>
          </section>
          <section class="rf-card">
            <div class="rf-card-head"><h3>Activity log</h3><div class="rf-card-actions rf-small rf-muted" data-activity-count></div></div>
            <div class="rf-table-wrap">
              <table class="rf-table">
                <thead><tr><th>When</th><th>Action</th><th>Who</th><th>Detail</th><th>Severity</th><th>IP</th><th>Device</th></tr></thead>
                <tbody data-activity><tr><td colspan="7" class="rf-center rf-muted">Loading&hellip;</td></tr></tbody>
              </table>
            </div>
            <div class="rf-card-foot rf-spread">
              <span data-activity-range></span>
              <span class="rf-inline">
                <button class="rf-btn ghost sm" data-activity-prev>Previous</button>
                <button class="rf-btn ghost sm" data-activity-next>Next</button>
              </span>
            </div>
          </section>
        </section>

        <!-- ------------------------------------------------- investments -- -->
        <section data-panel="investments" hidden>
          <div class="rf-grid cols-4 rf-mb" data-inv-stats></div>
          <div class="rf-grid side">
            <section class="rf-card">
              <div class="rf-card-head"><h3>Holdings</h3><div class="rf-card-actions rf-small rf-muted">valued at live prices</div></div>
              <div class="rf-table-wrap">
                <table class="rf-table">
                  <thead><tr><th>Customer</th><th>Asset</th><th class="num">Units</th><th class="num opt">Cost</th><th class="num">Value</th><th class="num">Gain / loss</th></tr></thead>
                  <tbody data-inv-holdings><tr><td colspan="6" class="rf-center rf-muted">Loading&hellip;</td></tr></tbody>
                </table>
              </div>
            </section>
            <div class="rf-stack">
              <section class="rf-card">
                <div class="rf-card-head"><h3>By asset</h3></div>
                <ul class="rf-list" data-inv-assets><li class="rf-muted rf-small">Loading&hellip;</li></ul>
              </section>
              <section class="rf-card">
                <div class="rf-card-head"><h3>Latest conversions</h3></div>
                <ul class="rf-list" data-inv-trades><li class="rf-muted rf-small">Loading&hellip;</li></ul>
              </section>
            </div>
          </div>
        </section>

        <!-- ------------------------------------------------------- setup -- -->
        <section data-panel="setup" hidden>
          <section class="rf-card rf-mb hs-setup-head">
            <div class="rf-card-body">
              <div class="hs-setup-progress"><strong data-setup-score>&mdash;</strong><span data-setup-sub>Checking the backend&hellip;</span></div>
              <div class="hs-setup-bar"><span data-setup-bar style="width:0%"></span></div>
              <p class="rf-small rf-muted" style="margin:12px 0 0">Every item is checked live against this deployment. Fix the ones marked <strong>To do</strong> in Supabase, Resend or Vercel, redeploy, then press <em>Check again</em>. The database step is one paste: <code>supabase/setup.sql</code> creates every table, and is safe to run again after updates.</p>
              <div class="rf-mt"><button class="rf-btn sm" type="button" data-setup-refresh>Check again</button> <a class="rf-btn ghost sm" href="/api/health?probe=1" target="_blank" rel="noopener">Raw health report</a></div>
            </div>
          </section>
          <div data-setup-list><div class="rf-skel" style="height:200px"></div></div>
        </section>

        <!-- ---------------------------------------------------- settings -- -->
        <section data-panel="settings" hidden>
          <form id="rf-settings-form">
            <div class="rf-grid cols-2">
              <section class="rf-card">
                <div class="rf-card-head"><h3>The institution</h3></div>
                <div class="rf-card-body">
                  <div class="rf-field"><label for="st-name">Bank name</label><input class="rf-input" id="st-name" name="bankName" /></div>
                  <div class="rf-field"><label for="st-routing">Routing number</label><input class="rf-input mono" id="st-routing" name="routingNumber" maxlength="9" /><div class="hint">Checked against the ABA checksum before it saves.</div></div>
                  <div class="rf-field"><label for="st-email">Support email</label><input class="rf-input" id="st-email" name="supportEmail" /></div>
                  <div class="rf-field"><label for="st-announcement">Announcement banner</label><input class="rf-input" id="st-announcement" name="announcement" placeholder="Shown to everyone, signed in or not" /></div>
                  <div class="rf-row">
                    <div class="rf-field"><label for="st-announcement-level">Banner tone</label><select class="rf-select" id="st-announcement-level" name="announcementLevel">${['info', 'warn', 'bad', 'ok'].map((l) => option(l)).join('')}</select></div>
                    <div class="rf-field"><label for="st-session">Session timeout (minutes)</label><input class="rf-input" id="st-session" name="sessionMinutes" type="number" min="5" max="120" /></div>
                  </div>
                </div>
              </section>

              <section class="rf-card">
                <div class="rf-card-head"><h3>How to reach us</h3></div>
                <div class="rf-card-body">
                  <p class="rf-small rf-muted" style="margin:0 0 16px">Printed on the public site, quoted in every alert email, and given out as the beneficiary bank on an incoming wire. Nothing here ships with a value and nothing is invented for you: anything left blank is left off the page rather than shown empty.</p>
                  <div class="rf-field"><label for="st-hours">Opening hours</label><input class="rf-input" id="st-hours" name="supportHours" placeholder="Monday to Friday, 8:00am to 9:00pm ET" /></div>
                  <div class="rf-row">
                    <div class="rf-field"><label for="st-phone">Telephone</label><input class="rf-input" id="st-phone" name="supportPhone" placeholder="+1 (620) 582-4212" /><div class="hint">Published on the site and spoken in alerts. Leave blank and the bank publishes no number. This is the number the automated line answers on.</div></div>
                    <div class="rf-field"><label for="st-fraud">Fraud line</label><input class="rf-input" id="st-fraud" name="fraudPhone" placeholder="Leave blank to use the main number" /></div>
                  </div>
                  <div class="rf-field"><label for="st-international">From abroad</label><input class="rf-input" id="st-international" name="internationalPhone" placeholder="A number reachable from outside the US" /></div>
                  <div class="rf-field"><label for="st-address">Mailing address</label><input class="rf-input" id="st-address" name="mailingAddress" placeholder="One line, as it would be written on an envelope" /><div class="hint">Also the beneficiary bank address on an incoming wire.</div></div>
                </div>
              </section>

              <section class="rf-card">
                <div class="rf-card-head"><h3>Verification and review</h3></div>
                <div class="rf-card-body">
                  <div class="rf-switch"><span class="t">One-time code on every outside transfer<small>Emailed, and texted where we have a mobile number, before the transfer is accepted.</small></span><input type="checkbox" name="requireOtpForTransfers" /></div>
                  <div class="rf-switch"><span class="t">Transfer PIN required<small>For customers who have set one.</small></span><input type="checkbox" name="requirePinForTransfers" /></div>
                  <div class="rf-switch"><span class="t">Hold outside transfers for review<small>Nothing leaves until someone here releases it.</small></span><input type="checkbox" name="holdTransfersForReview" /></div>
                  <div class="rf-switch"><span class="t">Maintenance mode<small>Shows a banner across the site.</small></span><input type="checkbox" name="maintenanceMode" /></div>
                  <div class="rf-field rf-mt"><label for="st-hold">Always review above</label><input class="rf-input" id="st-hold" name="holdThresholdCents" inputmode="decimal" /></div>
                  <div class="rf-field rf-mt"><label for="st-smsscope">Text messages</label><select class="rf-input" id="st-smsscope" name="smsScope"><option value="otp">One-time codes only</option><option value="all">Every alert the customer has on</option></select><div class="hint">Texts go to the mobile number on a customer's record. Codes only is the safer default: a bank that texts about everything teaches people to ignore its texts.</div></div>
                </div>
              </section>

              <section class="rf-card">
                <div class="rf-card-head"><h3>What the telephone line says</h3></div>
                <div class="rf-card-body">
                  <p class="rf-small rf-muted">Every word the automated line speaks, read fresh on each call - a change here is live on the next call, with no deploy. Leave a box empty to go back to the wording we ship. You can use <code>{bank}</code>, <code>{email}</code>, <code>{phone}</code> and <code>{last4}</code>, and they are filled in as it speaks.</p>

                  <h4 class="rf-sub">Getting through</h4>
                  <div class="rf-field"><label for="v-greeting">Greeting</label><textarea class="rf-input rf-voice-line" id="v-greeting" name="voice.greeting" rows="2"></textarea><div class="hint">Said first, before the first question.</div></div>
                  <div class="rf-field"><label for="v-menu">The menu</label><textarea class="rf-input rf-voice-line" id="v-menu" name="voice.menu" rows="2"></textarea><div class="hint">Said after the greeting. One key chooses: one for the balance, two for the status. Both go through the same two questions first.</div></div>
                  <div class="rf-field"><label for="v-menuRetry">A key that is on no menu</label><textarea class="rf-input rf-voice-line" id="v-menuRetry" name="voice.menuRetry" rows="2"></textarea></div>
                  <div class="rf-field"><label for="v-askAccount">Asking for the account digits</label><textarea class="rf-input rf-voice-line" id="v-askAccount" name="voice.askAccount" rows="2"></textarea></div>
                  <div class="rf-field"><label for="v-askBirthday">Asking for the birthday</label><textarea class="rf-input rf-voice-line" id="v-askBirthday" name="voice.askBirthday" rows="2"></textarea></div>
                  <div class="rf-field"><label for="v-retry">A wrong answer</label><textarea class="rf-input rf-voice-line" id="v-retry" name="voice.retry" rows="2"></textarea><div class="hint">Never say which half was wrong: that turns the line into a way of testing account numbers on their own.</div></div>
                  <div class="rf-field"><label for="v-exhausted">Out of tries</label><textarea class="rf-input rf-voice-line" id="v-exhausted" name="voice.exhausted" rows="2"></textarea></div>
                  <div class="rf-field"><label for="v-lockedOut">Set aside after too many wrong answers</label><textarea class="rf-input rf-voice-line" id="v-lockedOut" name="voice.lockedOut" rows="2"></textarea></div>
                  <div class="rf-field"><label for="v-ambiguous">The digits fit more than one customer</label><textarea class="rf-input rf-voice-line" id="v-ambiguous" name="voice.ambiguous" rows="2"></textarea><div class="hint">Nothing is read out in this case, so this message is all the caller gets.</div></div>

                  <h4 class="rf-sub">When the bank has stopped the account</h4>
                  <p class="rf-small rf-muted">Said only to a caller who has already given the right digits and the right birthday, so it tells them nothing they could not have got by hearing the balance. Switch one on to read the balance out after the message as well; off, the call ends there. Keep each message to what is wrong, not to what happens next, so it still reads correctly if you change the switch.</p>
                  <div class="rf-switch"><span class="t">Read the balance on a <strong>frozen</strong> account<small>A freeze stops money moving, not the owner knowing what is there.</small></span><input type="checkbox" name="read.frozen" /></div>
                  <div class="rf-switch"><span class="t">Read the balance on a <strong>dormant</strong> account<small>Nobody has touched it; the money is intact.</small></span><input type="checkbox" name="read.dormant" /></div>
                  <div class="rf-switch"><span class="t">Read the balance on a <strong>restricted</strong> account<small>Restricted is the state to use when you want a person in the loop.</small></span><input type="checkbox" name="read.restricted" /></div>
                  <div class="rf-switch"><span class="t">Read the balance for a <strong>suspended</strong> customer<small>Usually suspended while something is being looked into. Leaving this off means the line does not help whoever is being looked into.</small></span><input type="checkbox" name="read.suspended" /></div>
                  <div class="rf-switch"><span class="t">Read the balance on a <strong>closed</strong> account<small>There is rarely a live figure worth saying.</small></span><input type="checkbox" name="read.closed" /></div>
                  <div class="rf-switch"><span class="t">Read the balance on an account <strong>not open yet</strong></span><input type="checkbox" name="read.pending" /></div>
                  <div class="rf-field"><label for="v-holder">Naming the account holder</label><textarea class="rf-input rf-voice-line" id="v-holder" name="voice.holder" rows="2"></textarea><div class="hint">Said just before the figure, once the caller has answered both questions. Use {name} for the holder.</div></div>
                  <div class="rf-field"><label for="v-statusOk">Status: nothing wrong</label><textarea class="rf-input rf-voice-line" id="v-statusOk" name="voice.statusOk" rows="2"></textarea><div class="hint">The answer to "press two" when the account is in good order. A stopped account answers with its own message below instead.</div></div>
                  <div class="rf-field"><label for="v-suspended">Customer suspended</label><textarea class="rf-input rf-voice-line" id="v-suspended" name="voice.suspended" rows="2"></textarea></div>
                  <div class="rf-field"><label for="v-closed">Closed</label><textarea class="rf-input rf-voice-line" id="v-closed" name="voice.closed" rows="2"></textarea></div>
                  <div class="rf-field"><label for="v-frozen">Account frozen</label><textarea class="rf-input rf-voice-line" id="v-frozen" name="voice.frozen" rows="2"></textarea></div>
                  <div class="rf-field"><label for="v-restricted">Account restricted</label><textarea class="rf-input rf-voice-line" id="v-restricted" name="voice.restricted" rows="2"></textarea></div>
                  <div class="rf-field"><label for="v-dormant">Account dormant</label><textarea class="rf-input rf-voice-line" id="v-dormant" name="voice.dormant" rows="2"></textarea></div>
                  <div class="rf-field"><label for="v-pending">Not open yet</label><textarea class="rf-input rf-voice-line" id="v-pending" name="voice.pending" rows="2"></textarea></div>

                  <h4 class="rf-sub">Finishing, and when things go wrong</h4>
                  <div class="rf-field"><label for="v-another">Offering another account</label><textarea class="rf-input rf-voice-line" id="v-another" name="voice.another" rows="2"></textarea></div>
                  <div class="rf-field"><label for="v-goodbye">Signing off</label><textarea class="rf-input rf-voice-line" id="v-goodbye" name="voice.goodbye" rows="2"></textarea></div>
                  <div class="rf-field"><label for="v-silence">Nothing was keyed in</label><textarea class="rf-input rf-voice-line" id="v-silence" name="voice.silence" rows="2"></textarea></div>
                  <div class="rf-field"><label for="v-lost">The call lost its place</label><textarea class="rf-input rf-voice-line" id="v-lost" name="voice.lost" rows="2"></textarea></div>
                  <div class="rf-field"><label for="v-unavailable">The line cannot reach the bank</label><textarea class="rf-input rf-voice-line" id="v-unavailable" name="voice.unavailable" rows="2"></textarea></div>
                  <div class="rf-field"><label for="v-refused">The call cannot be taken</label><textarea class="rf-input rf-voice-line" id="v-refused" name="voice.refused" rows="2"></textarea></div>
                </div>
              </section>

              <section class="rf-card">
                <div class="rf-card-head"><h3>Investments</h3></div>
                <div class="rf-card-body">
                  <div class="rf-switch"><span class="t">Investments and Convert to assets<small>The Invest page, every Convert button, the price ticker and the Investments tab here. Off by default.</small></span><input type="checkbox" name="investEnabled" /></div>
                  <div class="rf-field rf-mt" data-invest-code>
                    <label for="st-invest-code">Unlock code</label>
                    <input class="rf-input" id="st-invest-code" name="investUnlockCode" type="password" inputmode="numeric" autocomplete="off" placeholder="Needed to switch investments on" />
                    <div class="hint">Switching investments off needs no code. The code is checked by the server and never stored.</div>
                  </div>
                </div>
              </section>

              <section class="rf-card">
                <div class="rf-card-head"><h3>Daily limits</h3></div>
                <div class="rf-card-body rf-row" data-limits></div>
              </section>

              <section class="rf-card">
                <div class="rf-card-head"><h3>Fees</h3></div>
                <div class="rf-card-body rf-row" data-fees></div>
              </section>
            </div>
            <div class="rf-inline rf-mt">
              <button class="rf-btn" type="submit" data-submit>Save settings</button>
              <span class="rf-small rf-muted" data-mail-configured></span>
            </div>
          </form>
        </section>

        <!-- ------------------------------------------- customer drawer -- -->
        <div class="rf-modal-backdrop rf-hide" data-customer-modal>
          <div class="rf-modal wide">
            <div class="rf-modal-head">
              <span class="rf-avatar" data-modal-avatar>RF</span>
              <h3 data-modal-name>Customer</h3>
              <button type="button" data-close-modal aria-label="Close">&times;</button>
            </div>
            <div class="rf-modal-body" data-modal-body></div>
          </div>
        </div>

        <!-- ------------------------------------------------ adjust modal -- -->
        <div class="rf-modal-backdrop rf-hide" data-adjust-modal>
          <div class="rf-modal">
            <div class="rf-modal-head">
              <h3>Adjust a balance</h3>
              <button type="button" data-close-modal aria-label="Close">&times;</button>
            </div>
            <form id="rf-adjust-form">
              <div class="rf-modal-body">
                <p class="rf-small rf-muted" data-adjust-account></p>
                <div class="rf-row">
                  <div class="rf-field">
                    <label for="ad-direction">Direction</label>
                    <select class="rf-select" id="ad-direction" name="direction">
                      <option value="credit">Credit (money in)</option>
                      <option value="debit">Debit (money out)</option>
                    </select>
                  </div>
                  <div class="rf-field"><label for="ad-amount">Amount</label><input class="rf-input money" id="ad-amount" name="amount" inputmode="decimal" placeholder="0.00" required /></div>
                </div>
                <div class="rf-field"><label for="ad-description">Description on the statement</label><input class="rf-input" id="ad-description" name="description" placeholder="WIRE IN - ACME CORP PAYROLL" required /></div>
                <div class="rf-row three">
                  <div class="rf-field"><label for="ad-method">Method</label><select class="rf-select" id="ad-method" name="method">${Object.entries(TRANSACTION_METHODS).map(([id, m]) => option(id, m.label)).join('')}</select></div>
                  <div class="rf-field"><label for="ad-category">Category</label><select class="rf-select" id="ad-category" name="category">${CATEGORIES.map((c) => option(c)).join('')}</select></div>
                  <div class="rf-field"><label for="ad-status">Status</label><select class="rf-select" id="ad-status" name="status"><option value="posted">Posted</option><option value="pending">Pending</option></select></div>
                </div>
                <div class="rf-row">
                  ${dateField({ id: 'ad-date', name: 'date', label: 'Value date', from: -10, to: 1 })}
                  <div class="rf-field"><label for="ad-time">Time</label><input class="rf-input" type="time" id="ad-time" name="time" step="60" /><div class="hint">Leave both blank for now. Set them to back-post a walk-in or an instruction taken while the network was down.</div></div>
                </div>
                <div class="rf-row">
                  <div class="rf-field"><label for="ad-merchant">Merchant or counterparty</label><input class="rf-input" id="ad-merchant" name="counterpartyName" /></div>
                </div>
                <div class="rf-row">
                  <div class="rf-field"><label for="ad-bank">Counterparty bank</label><input class="rf-input" id="ad-bank" name="counterpartyBank" /></div>
                  <div class="rf-field"><label for="ad-check">Check number</label><input class="rf-input mono" id="ad-check" name="checkNumber" maxlength="10" /></div>
                </div>
                <div class="rf-field"><label for="ad-memo">Memo shown to the customer</label><input class="rf-input" id="ad-memo" name="memo" /></div>
                <div class="rf-field"><label for="ad-note">Internal note</label><input class="rf-input" id="ad-note" name="note" /></div>
                <label class="rf-check"><input type="checkbox" name="notify" checked /><span>Email the customer about this</span></label>
                <div class="rf-notice bad rf-hide" data-form-error></div>
              </div>
              <div class="rf-modal-foot">
                <button class="rf-btn ghost" type="button" data-close-modal>Cancel</button>
                <button class="rf-btn" type="submit" data-submit>Post the entry</button>
              </div>
            </form>
          </div>
        </div>

        <!-- ------------------------------------------------ reject modal -- -->
        <div class="rf-modal-backdrop rf-hide" data-reject-modal>
          <div class="rf-modal narrow">
            <div class="rf-modal-head"><h3>Return this transfer</h3><button type="button" data-close-modal aria-label="Close">&times;</button></div>
            <form id="rf-reject-form">
              <div class="rf-modal-body">
                <p class="rf-small rf-muted" data-reject-summary></p>
                <div class="rf-field">
                  <label for="rj-reason">Reason</label>
                  <select class="rf-select" id="rj-reason" name="reasonCode">${REJECTION_REASONS.map((r) => option(r.code, r.label)).join('')}</select>
                </div>
                <div class="rf-field"><label for="rj-note">What the customer will read</label><textarea class="rf-textarea" id="rj-note" name="note" style="min-height:80px"></textarea></div>
                <div class="rf-notice bad rf-hide" data-form-error></div>
              </div>
              <div class="rf-modal-foot">
                <button class="rf-btn ghost" type="button" data-close-modal>Cancel</button>
                <button class="rf-btn danger" type="submit" data-submit>Return the funds</button>
              </div>
            </form>
          </div>
        </div>

        <!-- ------------------------------------------------ account modal -- -->
        <div class="rf-modal-backdrop rf-hide" data-account-modal>
          <div class="rf-modal">
            <div class="rf-modal-head"><h3>Open an account</h3><button type="button" data-close-modal aria-label="Close">&times;</button></div>
            <form id="rf-open-account-form">
              <div class="rf-modal-body">
                <div class="rf-field">
                  <label for="oa-product">Product</label>
                  <select class="rf-select" id="oa-product" name="productId">${PRODUCTS.map((p) => option(p.id, p.name)).join('')}</select>
                </div>
                <div class="rf-row">
                  <div class="rf-field"><label for="oa-nickname">Nickname</label><input class="rf-input" id="oa-nickname" name="nickname" /></div>
                  <div class="rf-field"><label for="oa-opening">Opening balance</label><input class="rf-input money" id="oa-opening" name="openingBalance" inputmode="decimal" placeholder="0.00" /></div>
                </div>
                <div class="rf-row">
                  <div class="rf-field"><label for="oa-credit">Credit limit (credit cards)</label><input class="rf-input" id="oa-credit" name="creditLimit" inputmode="decimal" /></div>
                  <div class="rf-field"><label for="oa-overdraft">Overdraft limit</label><input class="rf-input" id="oa-overdraft" name="overdraftLimit" inputmode="decimal" /></div>
                </div>
                <label class="rf-check"><input type="checkbox" name="issueCard" checked /><span>Issue a card on this account</span></label>
                <div class="rf-notice bad rf-hide" data-form-error></div>
              </div>
              <div class="rf-modal-foot">
                <button class="rf-btn ghost" type="button" data-close-modal>Cancel</button>
                <button class="rf-btn" type="submit" data-submit>Open the account</button>
              </div>
            </form>
          </div>
        </div>`;

const consoleOpts = {
  title: `Staff console | ${BANK.name}`,
  description: 'Rockfield staff console.',
  heading: 'Staff console',
  sub: 'Customers, money movement and everything that has been done today.',
  active: 'console',
  staff: true,
  // Signed out, this page shows its own staff sign-in card rather than
  // sending anyone to /signin and back.
  gate: true,
  content,
  extraScripts: ['/js/bank/console.js'],
  actions: `<form class="hs-staff-search" role="search" data-staff-search>
          <input class="rf-input" type="search" name="q" placeholder="Find a customer: name, email, phone or number" aria-label="Find a customer" autocomplete="off" />
          <div class="hs-search-results" data-search-results hidden></div>
        </form>`,
};

/**
 * The same console under two names.
 *
 * /admin is where staff are sent and where staff look - it was the client
 * services desk's address for as long as there was a desk - so it serves the
 * console itself rather than redirecting, and /console keeps working for every
 * link and bookmark that already points there. One page, built twice, so a
 * static host needs no rewrite to serve either.
 */
module.exports = ['console.html', 'admin.html'].map((file) => ({
  file,
  build: appPage,
  opts: consoleOpts,
}));
