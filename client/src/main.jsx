import React, { useEffect, useState, useCallback } from "react";
import { createRoot } from "react-dom/client";
import {
  LayoutDashboard, Users, Mail, Send, Plus, RefreshCw, LogOut
} from "lucide-react";
import "./style.css";

const API = "/api";

function App() {
  const [token, setToken] = useState(() => localStorage.getItem("wespa_token") || "");
  const [loginEmail, setLoginEmail] = useState("");
  const [password, setPassword] = useState("");
  const [page, setPage] = useState("dashboard");
  const [campaigns, setCampaigns] = useState([]);
  const [contacts, setContacts] = useState([]);
  const [stats, setStats] = useState({});
  const [loading, setLoading] = useState(false);
  const [contactSaving, setContactSaving] = useState(false);
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const [selectedCampaign, setSelectedCampaign] = useState(null);
  const [recipientMode, setRecipientMode] = useState("all");
  const [recipientText, setRecipientText] = useState("");
  const [newContactEmail, setNewContactEmail] = useState("");
  const [contactPage, setContactPage] = useState(1);
  const [contactTotal, setContactTotal] = useState(0);

  const [form, setForm] = useState({
    name: "", subject: "", html_body: "", text_body: ""
  });

  async function api(path, options = {}) {
    const response = await fetch(API + path, {
      ...options,
      headers: {
        ...(options.body instanceof FormData ? {} : { "Content-Type": "application/json" }),
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...options.headers
      }
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.error || `Request failed (${response.status})`);
    return data;
  }

  async function login(event) {
    event.preventDefault();
    setError("");
    setLoading(true);
    try {
      const data = await api("/auth/login", {
        method: "POST",
        body: JSON.stringify({ email: loginEmail.trim(), password })
      });
      localStorage.setItem("wespa_token", data.token);
      setToken(data.token);
      setPassword("");
    } catch (err) {
      setError(err.message);
    } finally {
      setLoading(false);
    }
  }

  function logout() {
    localStorage.removeItem("wespa_token");
    setToken("");
    setCampaigns([]);
    setContacts([]);
    setStats({});
    setMessage("");
    setError("");
  }

  const loadData = useCallback(async (requestedContactPage = contactPage) => {
    if (!token) return;
    setLoading(true);
    setError("");
    try {
      const [campaignData, contactData] = await Promise.all([
        api("/campaigns"),
        api(`/contacts?page=${requestedContactPage}&limit=100`)
      ]);
      setCampaigns(campaignData.campaigns || []);
      const rows = contactData.contacts || [];
      setContacts(rows);
      setContactPage(contactData.page || requestedContactPage);
      setContactTotal(Number(contactData.total ?? rows.length));
      const subscribed = rows.filter(c =>
        c.consent_status === "subscribed" && c.consent_source && c.consented_at
      ).length;
      setStats({
        contacts: Number(contactData.total ?? rows.length),
        subscribed,
        campaigns: (campaignData.campaigns || []).length
      });
    } catch (err) {
      setError(err.message);
      if (/unauthorized|token/i.test(err.message)) {
        localStorage.removeItem("wespa_token");
        setToken("");
      }
    } finally {
      setLoading(false);
    }
  }, [token, contactPage]);

  useEffect(() => {
    if (token) loadData(1);
  }, [token]); // load after sign-in

  async function addContact(event) {
    event.preventDefault();
    setError("");
    setMessage("");
    const email = newContactEmail.trim().toLowerCase();
    if (!email) {
      setError("Enter an email address.");
      return;
    }
    setContactSaving(true);
    try {
      const data = await api("/contacts", {
        method: "POST",
        body: JSON.stringify({ email })
      });
      setNewContactEmail("");
      setMessage(data.message || "Contact added. Consent remains unconfirmed until you record genuine permission.");
      await loadData(1);
      setPage("contacts");
    } catch (err) {
      setError(err.message);
    } finally {
      setContactSaving(false);
    }
  }

  async function createCampaign(event) {
    event.preventDefault();
    setError("");
    setMessage("");
    setLoading(true);
    try {
      await api("/campaigns", { method: "POST", body: JSON.stringify(form) });
      setMessage("Campaign created. Choose recipients when you send it.");
      setForm({ name: "", subject: "", html_body: "", text_body: "" });
      await loadData(1);
      setPage("campaigns");
    } catch (err) {
      setError(err.message);
    } finally {
      setLoading(false);
    }
  }

  function openSendDialog(campaign) {
    setSelectedCampaign(campaign);
    setRecipientMode("all");
    setRecipientText("");
    setError("");
    setMessage("");
  }

  async function sendCampaign(event) {
    event.preventDefault();
    if (!selectedCampaign) return;
    const emails = [...new Set(recipientText.split(/[\s,;]+/).map(v => v.trim().toLowerCase()).filter(Boolean))];
    if (recipientMode === "selected" && !emails.length) {
      setError("Enter at least one recipient email address.");
      return;
    }
    const confirmation = recipientMode === "all"
      ? "Queue this campaign for all eligible subscribed contacts?"
      : `Queue this campaign for ${emails.length} address(es)? Every address must be an existing contact with documented consent and no suppression.`;
    if (!window.confirm(confirmation)) return;
    setError("");
    setMessage("");
    setLoading(true);
    try {
      const data = await api(`/campaigns/${selectedCampaign.id}/send`, {
        method: "POST",
        body: JSON.stringify(recipientMode === "all" ? {} : { emails })
      });
      setMessage(`Campaign queued for ${data.recipients} eligible recipient(s).`);
      setSelectedCampaign(null);
      await loadData(1);
      setPage("campaigns");
    } catch (err) {
      setError(err.message);
    } finally {
      setLoading(false);
    }
  }

  if (!token) {
    return <div className="login-screen">
      <form className="login-card" onSubmit={login}>
        <h1>Wespa Mail</h1><p>Marketing Platform</p>
        {error && <div className="alert error">{error}</div>}
        <label>Email address</label>
        <input type="email" value={loginEmail} onChange={e => setLoginEmail(e.target.value)} required autoComplete="username" />
        <label>Password</label>
        <input type="password" value={password} onChange={e => setPassword(e.target.value)} required autoComplete="current-password" />
        <button className="primary full" disabled={loading}>{loading ? "Signing in..." : "Sign in"}</button>
      </form>
    </div>;
  }

  return <div className="app">
    <aside className="sidebar">
      <h2>✉ Wespa Mail</h2><p className="muted">MARKETING PLATFORM</p>
      <nav>
        <a className={page === "dashboard" ? "active" : ""} onClick={() => setPage("dashboard")}><LayoutDashboard /> Dashboard</a>
        <a className={page === "contacts" ? "active" : ""} onClick={() => setPage("contacts")}><Users /> Contacts</a>
        <a className={page === "campaigns" ? "active" : ""} onClick={() => setPage("campaigns")}><Mail /> Campaigns</a>
        <a className={page === "create" ? "active" : ""} onClick={() => setPage("create")}><Plus /> Create campaign</a>
      </nav>
      <div className="sidebar-bottom"><button onClick={logout} className="logout"><LogOut size={16} /> Sign out</button></div>
    </aside>

    <main className="main">
      <header>
        <div><h1>{page === "create" ? "Create campaign" : page === "campaigns" ? "Campaigns" : page === "contacts" ? "Contacts" : "Dashboard"}</h1><p>Wespa Mail Marketing</p></div>
        <button className="primary" onClick={() => loadData()} disabled={loading}><RefreshCw size={16} /> Refresh</button>
      </header>
      {message && <div className="alert success">{message}</div>}
      {error && <div className="alert error">{error}</div>}

      {selectedCampaign && <section className="panel editor send-panel">
        <h2>Choose recipients</h2><p>Campaign: <strong>{selectedCampaign.name}</strong></p>
        <form onSubmit={sendCampaign}>
          <label className="radio-label"><input type="radio" name="recipientMode" checked={recipientMode === "all"} onChange={() => setRecipientMode("all")} /> Send to all eligible subscribed contacts</label>
          <label className="radio-label"><input type="radio" name="recipientMode" checked={recipientMode === "selected"} onChange={() => setRecipientMode("selected")} /> Enter specific email addresses</label>
          {recipientMode === "selected" && <>
            <textarea rows={5} value={recipientText} onChange={e => setRecipientText(e.target.value)} placeholder={"customer1@example.com\ncustomer2@example.com"} />
            <p className="editor-note">Addresses must already exist in Contacts, have documented subscription consent, and not be suppressed. Adding an address does not itself create consent.</p>
          </>}
          <div className="button-row"><button className="primary" type="submit" disabled={loading}><Send size={16} /> {loading ? "Queueing..." : "Queue campaign"}</button><button type="button" onClick={() => setSelectedCampaign(null)} disabled={loading}>Cancel</button></div>
        </form>
      </section>}

      {page === "dashboard" && <>
        <section className="stats">
          <div className="card"><Users /><p>Total contacts</p><h2>{stats.contacts || 0}</h2></div>
          <div className="card"><Users /><p>Subscribed on this page</p><h2>{stats.subscribed || 0}</h2></div>
          <div className="card"><Mail /><p>Campaigns</p><h2>{stats.campaigns || 0}</h2></div>
          <div className="card"><Send /><p>Emails accepted by SMTP</p><h2>{campaigns.reduce((sum, c) => sum + Number(c.sent || 0), 0)}</h2></div>
        </section>
        <section className="panel"><h3>Recent campaigns</h3><CampaignTable campaigns={campaigns.slice(0, 5)} openSendDialog={openSendDialog} /></section>
      </>}

      {page === "contacts" && <section className="panel">
        <div className="section-heading"><div><h2>Contacts</h2><p>Add addresses individually. New contacts are saved as consent unknown.</p></div></div>
        <form className="add-contact-form" onSubmit={addContact}>
          <div className="contact-input"><label htmlFor="new-contact-email">Email address</label><input id="new-contact-email" type="email" value={newContactEmail} onChange={e => setNewContactEmail(e.target.value)} placeholder="person@example.com" maxLength={255} required /></div>
          <button className="primary" type="submit" disabled={contactSaving}>{contactSaving ? "Adding..." : <><Plus size={16} /> Add contact</>}</button>
        </form>
        <p className="editor-note"><Users size={17} /> New contacts are not automatically subscribed. Only contacts with genuine, documented permission can receive marketing campaigns.</p>
        <div className="table-wrap"><table><thead><tr><th>Email</th><th>Name</th><th>Consent</th></tr></thead>
          <tbody>{contacts.map(c => <tr key={c.id}><td>{c.email}</td><td>{[c.first_name, c.last_name].filter(Boolean).join(" ") || "—"}</td><td><span className={`status-pill ${c.consent_status || "unknown"}`}>{c.consent_status || "unknown"}</span></td></tr>)}
          {!contacts.length && <tr><td colSpan="3">No contacts on this page.</td></tr>}</tbody></table></div>
        <div className="pagination"><span>{contactTotal} contacts total · Page {contactPage}</span><div><button type="button" disabled={contactPage <= 1 || loading} onClick={() => loadData(contactPage - 1)}>Previous</button><button type="button" disabled={contacts.length < 100 || loading} onClick={() => loadData(contactPage + 1)}>Next</button></div></div>
      </section>}

      {page === "create" && <section className="panel editor">
        <h2>New email campaign</h2><p>Compose your email and save it before choosing recipients.</p>
        <form onSubmit={createCampaign}>
          <label>Campaign name</label><input value={form.name} onChange={e => setForm({ ...form, name: e.target.value })} placeholder="Summer promotion" required maxLength={255} />
          <label>Email subject</label><input value={form.subject} onChange={e => setForm({ ...form, subject: e.target.value })} placeholder="Your email subject" required maxLength={255} />
          <label>Email content (HTML supported)</label><textarea rows={12} value={form.html_body} onChange={e => setForm({ ...form, html_body: e.target.value })} placeholder="<h1>Hello!</h1><p>Your message here.</p>" required />
          <label>Plain text alternative (optional)</label><textarea rows={4} value={form.text_body} onChange={e => setForm({ ...form, text_body: e.target.value })} placeholder="Plain text version of your email" />
          <div className="editor-note"><Users size={18} /> Campaigns are sent only to eligible contacts with documented consent. Suppressed and unsubscribed addresses are excluded.</div>
          <button className="primary" disabled={loading}><Plus size={17} /> {loading ? "Saving..." : "Save campaign"}</button>
        </form>
      </section>}

      {page === "campaigns" && <section className="panel">
        <div className="section-heading"><h2>Your campaigns</h2><button className="primary" onClick={() => setPage("create")}><Plus size={16} /> New campaign</button></div>
        <CampaignTable campaigns={campaigns} openSendDialog={openSendDialog} />
      </section>}
    </main>
  </div>;
}

function CampaignTable({ campaigns, openSendDialog }) {
  if (!campaigns.length) return <div className="empty"><Mail size={40} /><h3>No campaigns yet</h3><p>Create your first email campaign.</p></div>;
  return <div className="table-wrap"><table><thead><tr><th>Campaign</th><th>Subject</th><th>Status</th><th>Sent</th><th>Failed</th><th>Action</th></tr></thead>
    <tbody>{campaigns.map(c => <tr key={c.id}><td>{c.name}</td><td>{c.subject}</td><td><span className={`status-pill ${c.status}`}>{c.status}</span></td><td>{c.sent || 0}</td><td>{c.failed || 0}</td><td>{["draft", "failed"].includes(c.status) && <button className="send-button" onClick={() => openSendDialog(c)}><Send size={14} /> Send</button>}</td></tr>)}</tbody>
  </table></div>;
}

createRoot(document.getElementById("root")).render(<App />);
