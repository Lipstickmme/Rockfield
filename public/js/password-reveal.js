/* Show the password.
 *
 * One script for every password box on the site, rather than a toggle built
 * into each of the dozen forms that has one: the sign-in page, the staff gate
 * at /admin, registration, the reset form, the two change-password forms, the
 * transfer PIN, the investments unlock code at the console.
 *
 * Why it is worth having at all: people type long passwords from a manager or
 * off a card, on a phone, and a mistyped character they cannot see means a
 * failed sign-in, which on this site counts towards a lockout. Letting someone
 * check what they typed prevents more harm than hiding it does - the shoulder
 * surfer the dots protect against is rarer than the typo - and it is off by
 * default, so nothing is revealed unless the person asks for it.
 *
 * Deliberately not a browser autofill target: the button is type="button" with
 * no name, so it never submits a form and never ends up in a POST body.
 */
(function () {
  'use strict';

  var OPEN = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"'
    + ' stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">'
    + '<path d="M1.8 12S5.5 5 12 5s10.2 7 10.2 7-3.7 7-10.2 7S1.8 12 1.8 12Z"/>'
    + '<circle cx="12" cy="12" r="3.2"/></svg>';

  var SHUT = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"'
    + ' stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">'
    + '<path d="M1.8 12S5.5 5 12 5s10.2 7 10.2 7-3.7 7-10.2 7S1.8 12 1.8 12Z"/>'
    + '<circle cx="12" cy="12" r="3.2"/><path d="M4 20 20 4"/></svg>';

  /** Fields that are not really passwords, and would look odd with an eye. */
  function skip(input) {
    if (input.dataset.noReveal === '' || input.dataset.noReveal === 'true') return true;
    if (input.disabled || input.readOnly) return true;
    return false;
  }

  function attach(input) {
    if (!input || input.dataset.revealReady) return;
    if (input.type !== 'password' || skip(input)) return;
    input.dataset.revealReady = '1';

    var wrap = document.createElement('span');
    wrap.className = 'rf-reveal-wrap';

    var button = document.createElement('button');
    button.type = 'button';
    button.className = 'rf-reveal';
    button.tabIndex = -1;            // the field, then the next field: the eye
    button.innerHTML = OPEN;         // is for the mouse and for touch, and a
    button.title = 'Show password';  // keyboard user has the field's own menu
    button.setAttribute('aria-label', 'Show password');
    button.setAttribute('aria-pressed', 'false');

    input.parentNode.insertBefore(wrap, input);
    wrap.appendChild(input);
    wrap.appendChild(button);

    button.addEventListener('click', function () {
      var showing = input.type === 'text';
      input.type = showing ? 'password' : 'text';
      button.innerHTML = showing ? OPEN : SHUT;
      var label = showing ? 'Show password' : 'Hide password';
      button.title = label;
      button.setAttribute('aria-label', label);
      button.setAttribute('aria-pressed', showing ? 'false' : 'true');
      // Put the caret back where it was, so clicking the eye mid-typing does
      // not send the cursor to the end of what you have written.
      var at = input.value.length;
      try { input.setSelectionRange(at, at); } catch (err) { /* not all types allow it */ }
      input.focus();
    });

    /* A revealed password should not survive the page. Hide it again when the
       form is submitted or the tab is left, so a password is not sitting in
       plain sight on a screen nobody is looking at. */
    var conceal = function () {
      if (input.type !== 'text') return;
      input.type = 'password';
      button.innerHTML = OPEN;
      button.title = 'Show password';
      button.setAttribute('aria-label', 'Show password');
      button.setAttribute('aria-pressed', 'false');
    };
    if (input.form) input.form.addEventListener('submit', conceal);
    document.addEventListener('visibilitychange', function () {
      if (document.hidden) conceal();
    });
  }

  function scan(root) {
    var fields = (root || document).querySelectorAll('input[type="password"]');
    for (var i = 0; i < fields.length; i += 1) attach(fields[i]);
  }

  function start() {
    scan(document);
    // The console and the app draw their panels after load, and the staff gate
    // appears when a session turns out to be missing, so watch for later ones.
    if (!window.MutationObserver) return;
    new MutationObserver(function (records) {
      for (var i = 0; i < records.length; i += 1) {
        var added = records[i].addedNodes;
        for (var j = 0; j < added.length; j += 1) {
          var node = added[j];
          if (node.nodeType !== 1) continue;
          if (node.matches && node.matches('input[type="password"]')) attach(node);
          else if (node.querySelectorAll) scan(node);
        }
      }
    }).observe(document.documentElement, { childList: true, subtree: true });
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start);
  else start();
}());
