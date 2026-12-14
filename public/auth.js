// Log in, sign up, forgot password and reset password: one page, four modes picked by the URL.
(function () {
  'use strict';
  var $ = function (id) { return document.getElementById(id); };
  var show = function (id, on) { $(id).classList.toggle('hidden', !on); };
  var mode = { '/signup': 'signup', '/forgot': 'forgot', '/reset': 'reset' }[location.pathname] || 'login';

  // The reset token comes in the emailed link; take it out of the address bar and history.
  var token = '';
  if (mode === 'reset') {
    token = new URLSearchParams(location.search).get('token') || '';
    history.replaceState(null, '', '/reset');
  }

  var copy = {
    login: ['Log in', 'Welcome back.', 'Log in'],
    signup: ['Create your account', 'Simple, privacy-friendly analytics. No cookie banner needed.', 'Create account'],
    forgot: ['Forgot your password?', 'Enter your email and we’ll send you a link to choose a new one.', 'Send reset link'],
    reset: ['Choose a new password', 'You’ll be logged in right after, and logged out everywhere else.', 'Save new password']
  }[mode];
  document.title = copy[0] + ' · ' + document.title;
  $('title').textContent = copy[0];
  $('subtitle').textContent = copy[1];
  $('submit').textContent = copy[2];

  show('name-field', mode === 'signup');
  show('email-field', mode !== 'reset');
  show('password-field', mode !== 'forgot');
  show('confirm-field', mode === 'reset');
  show('forgot-link', mode === 'login');
  $('email').required = mode !== 'reset';
  $('password').required = mode !== 'forgot';
  $('confirm').required = mode === 'reset';
  if (mode === 'signup' || mode === 'reset') {
    $('password').autocomplete = 'new-password';
    $('password').placeholder = 'At least 8 characters';
  }
  if (mode === 'reset') $('password-label').textContent = 'New password';

  var links = {
    login: ['No account yet? ', '/signup', 'Sign up'],
    signup: ['Already have an account? ', '/login', 'Log in'],
    forgot: ['Remembered it? ', '/login', 'Log in'],
    reset: ['Link not working? ', '/forgot', 'Get a new one']
  }[mode];
  var a = document.createElement('a');
  a.href = links[1]; a.textContent = links[2];
  $('switch').append(links[0], a);

  if (mode === 'reset' && !token) {
    $('error').textContent = 'This reset link is incomplete. Open the link from the email again, or ask for a new one.';
    $('submit').disabled = true;
  }

  function post(path, body) {
    return fetch(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
      .then(function (r) {
        return r.json().then(function (d) { if (!r.ok) throw new Error(d.error || 'Something went wrong'); return d; });
      });
  }

  $('auth-form').addEventListener('submit', function (e) {
    e.preventDefault();
    $('error').textContent = '';
    if (mode === 'reset' && $('password').value !== $('confirm').value) {
      $('error').textContent = 'The two passwords don’t match.';
      return;
    }
    $('submit').disabled = true;
    var req;
    if (mode === 'forgot') req = post('/api/forgot', { email: $('email').value });
    else if (mode === 'reset') req = post('/api/reset', { token: token, password: $('password').value });
    else req = post(mode === 'signup' ? '/api/signup' : '/api/login',
      { email: $('email').value, password: $('password').value, name: mode === 'signup' ? $('name').value : undefined });

    req.then(function () {
      if (mode !== 'forgot') { location.href = '/'; return; }
      $('done').textContent = 'If an account exists for ' + $('email').value.trim() +
        ', a reset link is on its way. It expires in 1 hour. Check your spam folder too.';
      show('done', true); show('email-field', false); show('submit', false);
    }).catch(function (err) {
      $('error').textContent = err.message;
      $('submit').disabled = false;
    });
  });
})();
