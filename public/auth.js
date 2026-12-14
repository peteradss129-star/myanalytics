(function () {
  'use strict';
  var $ = function (id) { return document.getElementById(id); };
  var signup = location.pathname === '/signup';

  $('title').textContent = signup ? 'Create your account' : 'Log in';
  $('subtitle').textContent = signup ? 'Simple, privacy-friendly analytics. No cookie banner needed.' : 'Welcome back.';
  $('submit').textContent = signup ? 'Create account' : 'Log in';
  $('password').autocomplete = signup ? 'new-password' : 'current-password';
  if (signup) {
    $('password').placeholder = 'At least 8 characters';
    $('name-field').classList.remove('hidden');
  }

  var a = document.createElement('a');
  a.href = signup ? '/login' : '/signup';
  a.textContent = signup ? 'Log in' : 'Sign up';
  $('switch').append(signup ? 'Already have an account? ' : 'No account yet? ', a);

  $('auth-form').addEventListener('submit', function (e) {
    e.preventDefault();
    $('error').textContent = '';
    $('submit').disabled = true;
    fetch(signup ? '/api/signup' : '/api/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: $('email').value, password: $('password').value, name: signup ? $('name').value : undefined })
    }).then(function (r) {
      return r.json().then(function (d) {
        if (!r.ok) throw new Error(d.error || 'Something went wrong');
        location.href = '/';
      });
    }).catch(function (err) {
      $('error').textContent = err.message;
      $('submit').disabled = false;
    });
  });
})();
