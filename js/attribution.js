/* Campaign tracking: remembers which ad, post or link brought the visitor, so each enquiry
   shows its source in the admin panel and the CRM.
   - first_touch: the first visit (kept for 90 days)
   - last_touch:  the latest visit that came from a campaign or another website; a later
                  direct visit (typed URL, bookmark) does not overwrite it
   Stored in localStorage on this site only: no cookies, nothing sent anywhere until the
   visitor submits the enquiry form. The server re-checks everything (api/_lib/attribution.js). */
(function () {
  var KEY = 'aia_attr_v1';
  var TTL_MS = 90 * 24 * 3600 * 1000;
  var KEYS = ['utm_source', 'utm_medium', 'utm_campaign', 'utm_term', 'utm_content', 'utm_id',
    'gclid', 'gbraid', 'wbraid', 'fbclid', 'msclkid', 'ttclid', 'li_fat_id', 'twclid'];

  var read = function () { try { return JSON.parse(localStorage.getItem(KEY)); } catch (e) { return null; } };
  var write = function (v) { try { localStorage.setItem(KEY, JSON.stringify(v)); } catch (e) { /* private mode: keep in memory */ } };

  var params = new URLSearchParams(location.search);
  var touch = { at: new Date().toISOString(), landing: location.pathname };
  var tagged = false;
  KEYS.forEach(function (k) {
    var v = params.get(k);
    if (v) { touch[k] = v.slice(0, 300); tagged = true; }
  });
  var external = false;
  try {
    if (document.referrer) {
      var r = new URL(document.referrer);
      if (r.host !== location.host && !params.has('order')) {   // ?order= : back from paying, not a new visit
        touch.referrer = r.origin + r.pathname; // never the query string: it can hold personal data
        external = true;
      }
    }
  } catch (e) { /* no referrer */ }

  var state = read();
  var valid = state && state.first && state.last && Date.now() - Date.parse(state.first.at) < TTL_MS;
  if (!valid) state = { first: touch, last: touch };
  else if (tagged || external) state.last = touch;
  write(state);

  // The URL is left as it is, so analytics or ad pixels added later can still read the tags.

  window.Attribution = {
    get: function () { return { first_touch: state.first, last_touch: state.last, page: location.pathname }; }
  };
})();
