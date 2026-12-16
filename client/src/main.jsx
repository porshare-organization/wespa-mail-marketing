import React, { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import {
  LayoutDashboard, Users, Mail, Send,
  Settings, Plus, RefreshCw, LogOut
} from "lucide-react";
import "./style.css";

const API = "/api";

function App() {
  const [token, setToken] = useState(
    () => localStorage.getItem("wespa_token") || ""
  );
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [page, setPage] = useState("dashboard");
  const [campaigns, setCampaigns] = useState([]);
  const [contacts, setContacts] = useState([]);
  const [stats, setStats] = useState({});
  const [loading, setLoading] = useState(false);
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const [selectedCampaign, setSelectedCampaign] = useState(null);
  const [recipientMode, setRecipientMode] = useState("all");
  const [recipientText, setRecipientText] = useState("");

  const [form, setForm] = useState({
    name: "",
    subject: "",
    html_body: "",
    text_body: ""
  });

  async function api(path, options = {}) {
    const response = await fetch(API + path, {
      ...options,
      headers: {
        "Content-Type": "application/json",
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...options.headers
      }
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.error || "Request failed");
    return data;
  }

  async function login(event) {
    event.preventDefault();
    setError("");
    try {
      const data = await api("/auth/login", {
        method: "POST",
        body: JSON.stringify({ email, password })
      });
      localStorage.setItem("wespa_token", data.token);
      setToken(data.token);
      setPassword("");
    } catch (err) {
      setError(err.message);
    }
  }

  function logout() {
    localStorage.removeItem("wespa_token");
    setToken("");
    setCampaigns([]);
    setContacts([]);
  }

  async function loadData() {
    setLoading(true);
    setError("");
    try {
      const [campaignData, contactData] = await Promise.all([
        api("/campaigns"),
        api("/contacts?limit=100")
      ]);
      setCampaigns(campaignData.campaigns || []);
      const contactRows = contactData.contacts || [];
      setContacts(contactRows);
      const subscribed = contactRows.filter(
        c => c.consent_status === "subscribed" && c.consent_source && c.consented_at
      ).length;
      setStats({
        contacts: contactData.total ?? contactRows.length,
        subscribed,
        campaigns: campaignData.campaigns?.length || 0
      });
    } catch (err) {
      setError(err.message);
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    if (token) loadData();
  }, [token]);

  async function createCampaign(event) {
    event.preventDefault();
    setError("");
    setMessage("");
    setLoading(true);
    try {
      await api("/campaigns", {
        method: "POST",
        body: JSON.stringify(form)
      });
      setMessage("Campaign created successfully. Choose recipients when you send it.");
      setForm({ name: "", subject: "", html_body: "", text_body: "" });
      await loadData();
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

    const emails = [...new Set(
      recipientText
        .split(/[\s,;]+/)
        .map(value => value.trim().toLowerCase())
        .filter(Boolean)
    )];

    if (recipientMode === "selected" && emails.length === 0) {
      setError("Enter at least one recipient email address.");
      return;
    }

    const confirmation = recipientMode === "all"
      ? "Queue this campaign for all eligible subscribed contacts?"
      : `Queue this campaign for these ${emails.length} address(es)? Each must already be a subscribed contact with documented consent.`;
    if (!window.confirm(confirmation)) return;

    setError("");
    setMessage("");
    setLoading(true);
    try {
      const payload = recipientMode === "all" ? {} : { emails };
      const data = await api(`/campaigns/${selectedCampaign.id}/send`, {
        method: "POST",
        body: JSON.stringify(payload)
      });
      setMessage(`Campaign queued. ${data.recipients} recipients selected.`);
      setSelectedCampaign(null);
      await loadData();
      setPage("campaigns");
    } catch (err) {
      setError(err.message);
    } finally {
      setLoading(false);
    }
  }

  if (!token) {
    return (
      <div className="login-screen">
        <form className="login-card" onSubmit={login}>
          <h1>Wespa Mail</h1>
          <p>Marketing Platform</p>
          {error && <div className="alert error">{error}</div>}
          <label>Email address</label>
          <input type="email" value={email} onChange={e => setEmail(e.target.value)} required />
          <label>Password</label>
          <input type="password" value={password} onChange={e => setPassword(e.target.value)} required />
          <button className="primary full" disabled={loading}>Sign in</button>
        </form>
      </div>
    );
  }

  return (
    <div className="app">
      <aside className="sidebar">
        <h2>✉ Wespa Mail</h2>
        <p className="muted">MARKETING PLATFORM</p>
        <nav>
          <a className={page === "dashboard" ? "active" : ""} onClick={() => setPage("dashboard")}><LayoutDashboard /> Dashboard</a>
          <a className={page === "contacts" ? "active" : ""} onClick={() => setPage("contacts")}><Users /> Contacts</a>
          <a className={page === "campaigns" ? "active" : ""} onClick={() => setPage("campaigns")}><Mail /> Campaigns</a>
          <a className={page === "create" ? "active" : ""} onClick={() => setPage("create")}><Plus /> Create campaign</a>
        </nav>
        <div className="sidebar-bottom">
          <button onClick={logout} className="logout"><LogOut size={16} /> Sign out</button>
        </div>
      </aside>

      <main className="main">
        <header>
          <div>
            <h1>{page === "create" ? "Create campaign" : page === "campaigns" ? "Campaigns" : page === "contacts" ? "Contacts" : "Dashboard"}</h1>
            <p>Wespa Mail Marketing</p>
          </div>
          <button className="primary" onClick={loadData} disabled={loading}><RefreshCw size={16} /> Refresh</button>
        </header>

        {message && <div className="alert success">{message}</div>}
        {error && <div className="alert error">{error}</div>}

        {selectedCampaign && (
          <section className="panel editor" style={{ marginBottom: 24 }}>
            <h2>Choose recipients</h2>
            <p>Campaign: <strong>{selectedCampaign.name}</strong></p>
            <form onSubmit={sendCampaign}>
              <label style={{ display: "block", margin: "14px 0 8px" }}>
                <input type="radio" name="recipientMode" checked={recipientMode === "all"} onChange={() => setRecipientMode("all")} />
                Send to all eligible subscribed contacts
              </label>
              <label style={{ display: "block", margin: "14px 0 8px" }}>
                <input type="radio" name="recipientMode" checked={recipientMode === "selected"} onChange={() => setRecipientMode("selected")} />
                Enter specific email addresses
              </label>
              {recipientMode === "selected" && (
                <>
                  <textarea
                    rows={5}
                    value={recipientText}
                    onChange={e => setRecipientText(e.target.value)}
                    placeholder={"customer1@example.com\ncustomer2@example.com"}
                    style={{ width: "100%", boxSizing: "border-box" }}
                  />
                  <p className="editor-note">
                    Enter addresses separated by commas, spaces, or new lines. Each address must already exist in Contacts, have documented subscription consent, and not be suppressed. Unverified addresses will be rejected.
                  </p>
                </>
              )}
              <button className="primary" type="submit" disabled={loading}>
                <Send size={16} /> {loading ? "Queueing..." : "Queue campaign"}
              </button>
              <button type="button" className="logout" style={{ marginLeft: 10 }} onClick={() => setSelectedCampaign(null)} disabled={loading}>Cancel</button>
            </form>
          </section>
        )}

        {page === "dashboard" && <>
          <section className="stats">
            <div className="card"><Users /><p>Total contacts loaded</p><h2>{stats.contacts || 0}</h2></div>
            <div className="card"><Users /><p>Subscribed contacts loaded</p><h2>{stats.subscribed || 0}</h2></div>
            <div className="card"><Mail /><p>Campaigns</p><h2>{stats.campaigns || 0}</h2></div>
            <div className="card"><Send /><p>Emails accepted by SMTP</p><h2>{campaigns.reduce((sum, c) => sum + Number(c.sent || 0), 0)}</h2></div>
          </section>
          <section className="panel"><h3>Recent campaigns</h3><CampaignTable campaigns={campaigns.slice(0, 5)} openSendDialog={openSendDialog} /></section>
        </>}

        {page === "create" && (
          <section className="panel editor">
            <h2>New email campaign</h2>
            <p>Compose your email and save it before choosing recipients.</p>
            <form onSubmit={createCampaign}>
              <label>Campaign name</label>
              <input value={form.name} onChange={e => setForm({ ...form, name: e.target.value })} placeholder="Summer promotion" required maxLength={255} />
              <label>Email subject</label>
              <input value={form.subject} onChange={e => setForm({ ...form, subject: e.target.value })} placeholder="Your email subject" required maxLength={255} />
              <label>Email content (HTML supported)</label>
              <textarea rows={12} value={form.html_body} onChange={e => setForm({ ...form, html_body: e.target.value })} placeholder="<h1>Hello!</h1><p>Your message here.</p>" required />
              <label>Plain text alternative (optional)</label>
              <textarea rows={4} value={form.text_body} onChange={e => setForm({ ...form, text_body: e.target.value })} placeholder="Plain text version of your email" />
              <div className="editor-note"><Users size={18} /> Choose all eligible contacts or enter specific subscribed contact addresses when you send the campaign.</div>
              <button className="primary" disabled={loading}><Plus size={17} /> {loading ? "Saving..." : "Save campaign"}</button>
            </form>
          </section>
        )}

        {page === "campaigns" && (
          <section className="panel">
            <div className="section-heading"><h2>Your campaigns</h2><button className="primary" onClick={() => setPage("create")}><Plus size={16} /> New campaign</button></div>
            <CampaignTable campaigns={campaigns} openSendDialog={openSendDialog} />
          </section>
        )}

        {page === "contacts" && (
          <section className="panel">
            <h2>Contacts</h2>
            <p>Showing up to 100 contacts from your database.</p>
            <div className="table-wrap"><table><thead><tr><th>Email</th><th>Name</th><th>Consent</th></tr></thead>
              <tbody>{contacts.map(contact => <tr key={contact.id}><td>{contact.email}</td><td>{[contact.first_name, contact.last_name].filter(Boolean).join(" ") || "—"}</td><td>{contact.consent_status}</td></tr>)}</tbody>
            </table></div>
          </section>
        )}
      </main>
    </div>
  );
}

function CampaignTable({ campaigns, openSendDialog }) {
  if (!campaigns.length) return <div className="empty"><Mail size={40} /><h3>No campaigns yet</h3><p>Create your first email campaign.</p></div>;
  return (
    <div className="table-wrap"><table>
      <thead><tr><th>Campaign</th><th>Subject</th><th>Status</th><th>Sent</th><th>Failed</th><th>Action</th></tr></thead>
      <tbody>{campaigns.map(campaign => (
        <tr key={campaign.id}>
          <td>{campaign.name}</td><td>{campaign.subject}</td>
          <td><span className={`status-pill ${campaign.status}`}>{campaign.status}</span></td>
          <td>{campaign.sent || 0}</td><td>{campaign.failed || 0}</td>
          <td>{["draft", "failed"].includes(campaign.status) && <button className="send-button" onClick={() => openSendDialog(campaign)}><Send size={14} /> Send</button>}</td>
        </tr>
      ))}</tbody>
    </table></div>
  );
}

createRoot(document.getElementById("root")).render(<App />);
