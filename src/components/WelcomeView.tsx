import { Anchor, ArrowRight, Download, FolderOpen, FolderPlus, Server, Sparkles } from "lucide-react";
import type { I18nDict } from "../i18n/zh";
import type { SvnVersionInfo } from "../types/svn";

interface WelcomeViewProps {
  dict: I18nDict;
  svnVersion: SvnVersionInfo | null;
  onCheckout: () => void;
  onOpenExisting: () => void;
  onBrowseRepo: () => void;
  onCreateDemoRepo: () => void;
  onOpenSettings: () => void;
}

export function WelcomeView({
  dict,
  svnVersion,
  onCheckout,
  onOpenExisting,
  onBrowseRepo,
  onCreateDemoRepo,
  onOpenSettings,
}: WelcomeViewProps) {
  return (
    <div className="welcome-view">
      <div className="welcome-hero">
        <div className="welcome-emblem" aria-hidden="true">
          <svg className="welcome-emblem-rings" viewBox="0 0 96 96" fill="none">
            <circle cx="48" cy="48" r="44" stroke="currentColor" strokeOpacity="0.14" strokeDasharray="4 4" />
            <circle cx="48" cy="48" r="35" stroke="currentColor" strokeOpacity="0.22" />
          </svg>
          <div className="welcome-emblem-core">
            <Anchor size={28} color="#ffffff" />
          </div>
        </div>

        <h1>{dict.appName}</h1>
        <p>{dict.tagline}</p>

        {svnVersion && (
          <div className="welcome-meta-pills">
            <span className="titlebar-pill svn115">
              <Sparkles size={11} />
              SVN {svnVersion.version}
            </span>
            {svnVersion.supportsStorePristine && (
              <span className="titlebar-pill">Pristines on Demand</span>
            )}
            {svnVersion.supportedWcFormats.length > 0 && (
              <span className="titlebar-pill mono">
                Format {svnVersion.supportedWcFormats[svnVersion.supportedWcFormats.length - 1]}
              </span>
            )}
          </div>
        )}

        {!svnVersion && (
          <div className="alert-box error" style={{ marginTop: 14, textAlign: "left" }}>
            {dict.sidebar.svnMissing} —{" "}
            <button
              onClick={onOpenSettings}
              style={{ textDecoration: "underline", fontWeight: 600, color: "inherit" }}
            >
              {dict.toolbar.settings}
            </button>
          </div>
        )}
      </div>

      <div className="welcome-grid">
        <button className="welcome-card" onClick={onCheckout}>
          <div className="welcome-card-top">
            <div className="welcome-card-icon indigo">
              <Download size={18} />
            </div>
            <ArrowRight size={14} className="welcome-card-arrow" />
          </div>
          <h3>{dict.welcome.checkoutTitle}</h3>
          <p>{dict.welcome.checkoutDesc}</p>
        </button>

        <button className="welcome-card" onClick={onOpenExisting}>
          <div className="welcome-card-top">
            <div className="welcome-card-icon">
              <FolderOpen size={18} />
            </div>
            <ArrowRight size={14} className="welcome-card-arrow" />
          </div>
          <h3>{dict.welcome.openTitle}</h3>
          <p>{dict.welcome.openDesc}</p>
        </button>

        <button className="welcome-card" onClick={onBrowseRepo}>
          <div className="welcome-card-top">
            <div className="welcome-card-icon cyan">
              <Server size={18} />
            </div>
            <ArrowRight size={14} className="welcome-card-arrow" />
          </div>
          <h3>{dict.welcome.repoTitle}</h3>
          <p>{dict.welcome.repoDesc}</p>
        </button>

        <button className="welcome-card" onClick={onCreateDemoRepo}>
          <div className="welcome-card-top">
            <div className="welcome-card-icon emerald">
              <FolderPlus size={18} />
            </div>
            <ArrowRight size={14} className="welcome-card-arrow" />
          </div>
          <h3>{dict.welcome.demoTitle}</h3>
          <p>{dict.welcome.demoDesc}</p>
        </button>
      </div>
    </div>
  );
}
