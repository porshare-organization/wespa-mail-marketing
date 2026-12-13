import React from "react";
import { createRoot } from "react-dom/client";
import {
  LayoutDashboard, Users, Mail, Send,
  BarChart3, Settings, Plus, CheckCircle,
  AlertCircle
} from "lucide-react";
import "./style.css";

function App() {
  return (
    <div className="app">
      <aside className="sidebar">
        <h2>? Wespa Mail</h2>
        <p className="muted">MARKETING PLATFORM</p>
        <nav>
          <a className="active"><LayoutDashboard/> Dashboard</a>
          <a><Users/> Contacts</a>
          <a><Mail/> Campaigns</a>
          <a><Send/> Templates</a>
          <a><BarChart3/> Analytics</a>
          <a><Settings/> Settings</a>
        </nav>
        <div className="sidebar-bottom">? Application running</div>
      </aside>

      <main className="main">
        <header>
          <div>
            <h1>Dashboard</h1>
            <p>Welcome to Wespa Mail Marketing</p>
          </div>
          <button className="primary"><Plus/> Create campaign</button>
        </header>

        <section className="stats">
          <div className="card"><Users/><p>Total contacts</p><h2>0</h2><small>Subscribers</small></div>
          <div className="card"><Mail/><p>Campaigns</p><h2>0</h2><small>Email campaigns</small></div>
          <div className="card"><CheckCircle/><p>Emails delivered</p><h2>0</h2><small>Successful deliveries</small></div>
          <div className="card"><AlertCircle/><p>Bounced emails</p><h2>0</h2><small>Failed deliveries</small></div>
        </section>

        <section className="content">
          <div className="panel">
            <h3>Recent campaigns</h3>
            <div className="empty">
              <Mail size={42}/>
              <h3>No campaigns yet</h3>
              <p>Create your first email campaign.</p>
            </div>
          </div>
          <div className="panel">
            <h3>System status</h3>
            <div className="status">Application interface <strong>Ready</strong></div>
            <div className="status">Database <strong>Pending</strong></div>
            <div className="status">Mailcow SMTP <strong>Not configured</strong></div>
            <div className="status">Email queue <strong>Not configured</strong></div>
          </div>
        </section>
        <footer>Wespa Mail Marketing © 2026</footer>
      </main>
    </div>
  );
}

createRoot(document.getElementById("root")).render(<App />);
