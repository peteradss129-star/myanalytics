// Contact form: sends the message to /api/contact and shows a thank-you card.
(function () {
  var form = document.getElementById('contact-form');
  if (!form) return;
  var msg = document.getElementById('contact-msg');
  var done = document.getElementById('contact-done');
  var btn = form.querySelector('button[type=submit]');

  // ?topic=bug (or idea, question, billing) picks the topic, for links from the dashboard.
  var want = new URLSearchParams(location.search).get('topic');
  var pick = want && form.querySelector('input[name=topic][value="' + want.replace(/[^a-z]/g, '') + '"]');
  if (pick) pick.checked = true;
  function syncTopic() {
    var t = form.querySelector('input[name=topic]:checked');
    form.classList.toggle('is-bug', !!t && t.value === 'bug');
  }
  form.addEventListener('change', syncTopic);
  syncTopic();

  // Logged-in customers don't have to type their e-mail.
  fetch('/api/contact', { credentials: 'same-origin' }).then(function (r) { return r.ok ? r.json() : null; }).then(function (me) {
    if (!me) return;
    if (me.email && !form.email.value) form.email.value = me.email;
    if (me.name && !form.name.value) form.name.value = me.name;
  }).catch(function () {});

  function say(text, bad) {
    msg.textContent = text;
    msg.classList.toggle('bad', !!bad);
  }

  form.addEventListener('submit', function (e) {
    e.preventDefault();
    var email = form.email.value.trim();
    var message = form.message.value.trim();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) { say('Enter your e-mail so we can reply.', true); form.email.focus(); return; }
    if (message.length < 5) { say('Write a few words in the message.', true); form.message.focus(); return; }
    var t = form.querySelector('input[name=topic]:checked');
    btn.disabled = true;
    say('Sending…');
    fetch('/api/contact', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        topic: t ? t.value : 'question', name: form.name.value.trim(), email: email,
        page: form.classList.contains('is-bug') ? form.page.value.trim() : '', message: message, website: form.website.value,
      }),
    }).then(function (r) {
      return r.json().catch(function () { return {}; }).then(function (d) {
        if (!r.ok) throw new Error(d.error || 'Something went wrong. Please try again.');
      });
    }).then(function () {
      document.getElementById('contact-done-email').textContent = email;
      form.classList.add('hidden');
      done.classList.remove('hidden');
      done.focus();
      form.message.value = '';
      form.page.value = '';
      say('');
    }).catch(function (err) {
      say(err.message, true);
    }).then(function () { btn.disabled = false; });
  });

  document.getElementById('contact-again').addEventListener('click', function () {
    done.classList.add('hidden');
    form.classList.remove('hidden');
    form.message.focus();
  });
})();
