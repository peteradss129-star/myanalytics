// Policy pages: privacy, terms, cancellation & refund, delivery, contact.
// Payment providers (Razorpay and others) ask for all five before they approve an account.
// Business details come from .env so nothing personal lives in the code.
'use strict';

const UPDATED = '15 December 2026';

function legalPages({ app, base, trialDays, plans, trialPageviews, trialSites = 1, env = process.env }) {
  const esc = v => String(v).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
  const name = esc((env.LEGAL_NAME || app).trim());
  const address = (env.LEGAL_ADDRESS || '').trim();
  const email = /^[^\s@"'<>]+@[^\s@"'<>]+\.[a-z]{2,}$/i.test(env.SUPPORT_EMAIL || '') ? env.SUPPORT_EMAIL.trim() : '';
  const phone = (env.SUPPORT_PHONE || '').trim();
  const city = esc((env.LEGAL_CITY || '').trim());
  const mail = email ? `<a href="mailto:${esc(email)}">${esc(email)}</a>` : 'the contact details on our <a href="/contact">contact page</a>';
  const courts = city ? `the courts of ${city}, India` : 'the courts of India';
  const fmt = n => Number(n).toLocaleString('en-US');
  const planRows = plans.map(p => `<tr><td>${esc(p.name)}</td><td>${fmt(p.pageviews)}</td><td>₹${fmt(p.inr[0])} / $${p.usd[0]}</td><td>₹${fmt(p.inr[1])} / $${p.usd[1]}</td></tr>`).join('');
  const planTable = `<table><thead><tr><th>Plan</th><th>Pageviews a month</th><th>Monthly</th><th>Yearly</th></tr></thead><tbody>${planRows}</tbody></table>`;
  const top = fmt(plans[plans.length - 1].pageviews);

  const pages = {
    privacy: ['Privacy Policy', `
<p>${name} ("we", "us") runs ${esc(app)} at <a href="${esc(base)}">${esc(base)}</a>, a website analytics service. This policy explains what we collect, why, and the choices you have. It covers two groups of people: <b>our customers</b>, who sign up and add their websites, and <b>visitors</b> of our customers' websites, whose visits are counted.</p>

<h2>1. Visitors of websites that use ${esc(app)}</h2>
<p>Our tracking script is built to count visits without identifying anyone.</p>
<ul>
<li><b>No cookies</b> and no local storage. Nothing is saved on the visitor's device.</li>
<li><b>No IP addresses are stored.</b> The IP address is used for a moment to look up the country, region and city, and to make a visitor code, then thrown away.</li>
<li>The visitor code is a one-way hash of the IP address, browser details, the website and a random value that changes every day and is then deleted. It cannot be turned back into an IP address, and the same person gets a different code the next day, so people cannot be followed across days or across websites.</li>
<li>What is stored for each visit: the page address, the referring website, UTM campaign tags, country, region and city, browser, operating system and device type, and the time.</li>
<li>Optional measurements: page speed numbers (how fast the page loaded) and "rage" or "dead" clicks (the label of a button that was clicked repeatedly or did nothing; e-mail addresses and long numbers in labels are masked, and text in form fields is never read).</li>
<li>Automated visitors (bots and crawlers) are counted separately by their name, for example "Googlebot".</li>
</ul>
<p>Our customers decide to use ${esc(app)} on their websites and control that data. For those visits we act as a data processor for the customer. Questions about a particular website should go to that website's owner.</p>

<h2>2. Our customers</h2>
<ul>
<li><b>Account:</b> e-mail address, optional name, and your password (stored only as a salted scrypt hash).</li>
<li><b>Websites</b> you add, and settings such as goals, funnels, share links, alerts and short links.</li>
<li><b>Telegram</b> chat ID, only if you connect Telegram alerts.</li>
<li><b>Google Analytics import</b>, only if you use it: you sign in with Google and allow read-only access to Google Analytics. We use that access once, to read daily totals (visitors, pageviews, visits, bounces, visit time, pages, sources, countries, devices, browsers and operating systems) of the property you pick, then hand the access back to Google. We never store your Google password or the access token on disk, and we read no data about individual people. The copied totals are kept with your website's statistics until you remove them (Remove imported data), the website or your account. ${esc(app)}'s use of information received from Google APIs follows the <a href="https://developers.google.com/terms/api-services-user-data-policy">Google API Services User Data Policy</a>, including the Limited Use requirements.</li>
<li><b>Payments</b> are handled by our payment partner (for example Razorpay). We receive the payment status, plan and amount. We never see or store full card numbers, UPI PINs or bank passwords.</li>
<li><b>Login cookie:</b> one cookie that keeps you logged in to the dashboard, and one that remembers light or dark mode. No advertising or tracking cookies.</li>
</ul>

<h2>3. Why we use it</h2>
<p>To run the service: show your dashboard, check your websites' health, send the alerts and e-mails you asked for (password reset, downtime, traffic alerts, plan and billing notices), take payments, prevent abuse, and meet legal and tax duties. We do not sell data, show ads, or use data to build profiles of people.</p>

<h2>4. Who we share it with</h2>
<p>Only service providers that help us run ${esc(app)}, under contract and only for that purpose:</p>
<ul>
<li>Server hosting (DigitalOcean) where the database is stored.</li>
<li>E-mail delivery (Brevo or Resend) for account and alert e-mails.</li>
<li>Telegram, only for alerts you switch on.</li>
<li>Google, only when you import from Google Analytics: we receive data from Google; we send Google nothing about you or your visitors.</li>
<li>Our payment partner (for example Razorpay) for payments.</li>
</ul>
<p>We may disclose information when required by law or to protect our rights, users or the public.</p>

<h2>5. How long we keep it</h2>
<p>Visit statistics are kept while your account is active so you can compare periods. When you remove a website or delete your account (Settings → Delete account), its statistics, settings and your account details are deleted from the live database right away and from backups within 30 days. Payment and invoice records are kept as long as tax law requires.</p>

<h2>6. Security</h2>
<p>All traffic uses HTTPS. Passwords are hashed, login sessions are stored only as hashes, and access to the server is restricted. No system is perfectly secure, but we work to protect your data and will tell affected customers without undue delay about a breach that puts them at risk.</p>

<h2>7. Your rights</h2>
<p>You can see and change your account details in Settings, export your statistics by asking us, and delete your account at any time. Under India's Digital Personal Data Protection Act, 2023, the EU/UK GDPR and similar laws you may have rights to access, correct, delete or object to the use of your personal data, and to complain to a regulator. Write to ${mail} and we will reply within 30 days.</p>

<h2>8. Children</h2>
<p>${esc(app)} is a tool for website owners and is not meant for anyone under 18. We do not knowingly collect children's data through customer accounts.</p>

<h2>9. Changes</h2>
<p>If we change this policy in a way that matters, we will update the date at the top and tell customers by e-mail or in the dashboard before the change takes effect.</p>

<h2>10. Contact</h2>
<p>${name}${address ? `, ${esc(address)}` : ''}. E-mail: ${mail}.</p>`],

    terms: ['Terms of Service', `
<p>These terms are an agreement between you and ${name} ("we", "us") for the use of ${esc(app)} at <a href="${esc(base)}">${esc(base)}</a> (the "service"). By creating an account you agree to them. If you use the service for a company, you confirm you may accept these terms for it.</p>

<h2>1. The service</h2>
<p>${esc(app)} counts visits to the websites you add and shows the results in a dashboard, with features such as goals, funnels, alerts, site health checks and short links. We may improve or change features over time.</p>

<h2>2. Your account</h2>
<p>You must be at least 18 and give a real e-mail address. Keep your password safe: you are responsible for what happens in your account. Tell us at once at ${mail} if you think someone else has access.</p>

<h2>3. Free trial</h2>
<p>New accounts get a ${trialDays}-day free trial with every feature, up to ${fmt(trialPageviews)} pageviews in total and ${trialSites === 1 ? '1 website' : `up to ${trialSites} websites`}, without a card. When the trial ends without a plan, the dashboard is locked and new visits are no longer recorded. Your existing data is kept, and everything comes back when you choose a plan.</p>

<h2>4. Plans, limits and payment</h2>
<p>There is one paid plan, Pro, with every feature and no limit on the number of websites. It comes in steps priced by pageviews per month, counted across all websites in your account from the day your plan started (for example from the 10th of one month to the 10th of the next):</p>
${planTable}
<ul>
<li>Prices are in Indian rupees for customers in India and in US dollars elsewhere. Taxes such as GST are added where they apply.</li>
<li>Plans are paid in advance for one month or one year. A yearly plan costs the same as 10 months. Plans for more than ${top} pageviews a month are available on request.</li>
<li>When a month's pageviews reach your plan's limit, <b>new visits stop being recorded</b> until your next plan month starts or you move up a step. We e-mail you at 80% and 100% of the limit.</li>
<li>When a paid period ends without renewal, the dashboard is locked and new visits are no longer recorded, as at the end of the trial.</li>
<li>We may change prices for future periods. We will tell you at least 30 days before a change affects you.</li>
</ul>

<h2>5. Cancellation and refunds</h2>
<p>You can cancel at any time. Refunds follow our <a href="/refund">Cancellation &amp; Refund Policy</a>.</p>

<h2>6. Your responsibilities</h2>
<ul>
<li>Add only websites you own or are allowed to manage.</li>
<li>Follow the privacy laws that apply to your website and tell your visitors about the analytics you use, for example in your own privacy policy.</li>
<li>Do not send personal data (such as names, e-mail addresses or phone numbers) to us in page addresses, goal names or goal details.</li>
<li>Do not misuse the service: no fake or automated traffic meant to overload it, no attempts to break into it or into other accounts, and no use for anything illegal.</li>
</ul>

<h2>7. Your data</h2>
<p>The statistics of your websites belong to you. We use them only to provide the service, as described in our <a href="/privacy">Privacy Policy</a>. You can delete them at any time.</p>

<h2>8. Availability</h2>
<p>We work to keep ${esc(app)} running all the time, but we do not promise it will never be interrupted, for example during maintenance or problems with our hosting providers. Visits sent while the service is unavailable may not be recorded.</p>

<h2>9. Liability</h2>
<p>The service is provided "as is". To the extent the law allows, we are not liable for indirect or consequential losses, such as lost profits or lost data, and our total liability for any claim is limited to the amount you paid us in the 12 months before the claim.</p>

<h2>10. Ending the agreement</h2>
<p>You can delete your account at any time in Settings. We may suspend or close accounts that break these terms or do not pay, and will tell you first unless the problem is serious or urgent.</p>

<h2>11. Law and disputes</h2>
<p>These terms are governed by the laws of India. Any dispute will be handled by ${courts}. Before going to court, please write to us so we can try to solve it together.</p>

<h2>12. Changes</h2>
<p>We may update these terms. If a change matters, we will update the date at the top and tell you by e-mail or in the dashboard at least 15 days before it applies. Using the service after that means you accept the new terms.</p>

<h2>13. Contact</h2>
<p>${name}${address ? `, ${esc(address)}` : ''}. E-mail: ${mail}.</p>`],

    refund: ['Cancellation & Refund Policy', `
<p>We want you to pay only for something that works for you. That's why every account starts with a <b>${trialDays}-day free trial</b> with every feature and no card needed, so you can test ${esc(app)} fully before paying.</p>

<h2>Cancelling</h2>
<ul>
<li>You can cancel at any time, from Settings or by writing to ${mail}.</li>
<li>After cancelling, your plan keeps working until the end of the period you already paid for. It is not renewed after that.</li>
<li>Your data is kept so you can come back later. If you want it deleted, delete your account in Settings.</li>
</ul>

<h2>Refunds</h2>
<ul>
<li><b>Monthly plans:</b> no refunds for the current month once it has been paid, because the free trial lets you try everything first.</li>
<li><b>Yearly plans:</b> a full refund if you ask within <b>7 days</b> of payment. After 7 days, yearly plans are not refundable, but you keep access until the end of the year.</li>
<li><b>Charged twice, or charged for something you did not get:</b> always refunded in full. Write to us with the payment details.</li>
<li><b>Service failure:</b> if ${esc(app)} was unavailable for a long time through our fault, write to us and we will extend your plan or refund the affected period.</li>
</ul>

<h2>How refunds are paid</h2>
<p>Approved refunds go back to the original payment method (card, UPI, net banking or wallet) through our payment partner within <b>5–7 business days</b>. Your bank may take a few more days to show it.</p>

<h2>Changing plans</h2>
<p>You can move up a step at any time; the change applies straight away. Moving down a step applies from your next billing period.</p>

<h2>Contact</h2>
<p>For cancellations and refunds write to ${mail}${phone ? ` or call ${esc(phone)}` : ''}. We reply within 2 business days.</p>`],

    delivery: ['Delivery Policy', `
<p>${esc(app)} is an online software service (SaaS). <b>Nothing is shipped physically.</b></p>
<ul>
<li><b>Free trial:</b> available straight after sign-up at <a href="${esc(base)}">${esc(base)}</a>.</li>
<li><b>Paid plans:</b> switched on in your account within minutes of a successful payment, and at the latest within 24 hours. A confirmation is sent to your e-mail address.</li>
<li>You use the service in your web browser by logging in to your account. There is nothing to download apart from a one-line tracking code that you add to your website.</li>
</ul>
<p>If your plan is not active within 24 hours of payment, write to ${mail} with your payment details and we will fix it or refund you in full.</p>`],

    contact: ['Contact us', `
<p class="contact-lead">Found a bug, have an idea, or a question about your account or a payment? Write to us. A real person reads every message.</p>
<div class="contact-wrap">
<form class="contact-form" id="contact-form" novalidate>
  <fieldset class="topic-pills">
    <legend>What's it about?</legend>
    <label><input type="radio" name="topic" value="bug"><span>🐞 Bug report</span></label>
    <label><input type="radio" name="topic" value="idea"><span>💡 Suggestion</span></label>
    <label><input type="radio" name="topic" value="question" checked><span>💬 Question</span></label>
    <label><input type="radio" name="topic" value="billing"><span>💳 Billing</span></label>
  </fieldset>
  <div class="contact-row">
    <label>Your name <input type="text" name="name" maxlength="80" autocomplete="name"></label>
    <label><span>E-mail <b aria-hidden="true">*</b></span><input type="email" name="email" maxlength="254" autocomplete="email" required></label>
  </div>
  <label class="bug-only">Page where it happened <input type="text" name="page" maxlength="300" placeholder="For example ${esc(base)}/pricing"></label>
  <label><span>Message <b aria-hidden="true">*</b></span><textarea name="message" rows="6" maxlength="4000" required placeholder="Tell us what happened, or what you'd like to see."></textarea></label>
  <label class="hp" aria-hidden="true">Leave this empty <input type="text" name="website" tabindex="-1" autocomplete="off"></label>
  <div class="contact-send">
    <button class="btn btn-primary btn-lg" type="submit">Send message</button>
    <span class="contact-msg" id="contact-msg" role="status"></span>
  </div>
</form>
<div class="contact-done hidden" id="contact-done" tabindex="-1">
  <div class="contact-done-icon" aria-hidden="true">✓</div>
  <h2>Thanks, we got it!</h2>
  <p>We'll reply to <b id="contact-done-email"></b> within 2 business days. For bugs, we'll let you know when it's fixed.</p>
  <button class="btn btn-ghost" type="button" id="contact-again">Send another message</button>
</div>
<aside class="contact-side">
  <div class="contact-card">
    <h2>Business details</h2>
    <dl class="contact-list">
    <dt>Business name</dt><dd>${name}</dd>
    ${address ? `<dt>Address</dt><dd>${esc(address).replace(/\n/g, '<br>')}</dd>` : ''}
    ${email ? `<dt>E-mail</dt><dd><a href="mailto:${esc(email)}">${esc(email)}</a></dd>` : ''}
    ${phone ? `<dt>Phone</dt><dd><a href="tel:${esc(phone.replace(/[^\d+]/g, ''))}">${esc(phone)}</a></dd>` : ''}
    <dt>Website</dt><dd><a href="${esc(base)}">${esc(base.replace(/^https?:\/\//, ''))}</a></dd>
    </dl>
  </div>
  <div class="contact-card">
    <h2>When we reply</h2>
    <p>Within 2 business days, Monday to Friday, 10:00–18:00 IST. Usually much sooner.</p>
  </div>
  <div class="contact-card">
    <h2>Quick answers</h2>
    <ul class="contact-links">
      <li><a href="/docs">Setup guide &amp; docs</a></li>
      <li><a href="/pricing">Plans &amp; pricing</a></li>
      <li><a href="/refund">Cancellations &amp; refunds</a></li>
    </ul>
  </div>
</aside>
</div>
<script src="/contact.js" defer></script>`],
  };
  const missing = [];
  if (!env.LEGAL_NAME) missing.push('LEGAL_NAME');
  if (!address) missing.push('LEGAL_ADDRESS');
  if (!email) missing.push('SUPPORT_EMAIL');
  if (!phone) missing.push('SUPPORT_PHONE');
  return { pages, updated: UPDATED, missing };
}

module.exports = { legalPages };
