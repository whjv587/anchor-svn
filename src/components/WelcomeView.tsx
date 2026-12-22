import { Anchor, Download, FolderOpen, FolderPlus, Server } from "lucide-react";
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
        <div
          style={{
            width: 58,
            height: 58,
            borderRadius: 16,
            margin: "0 auto",
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            background: "linear-gradient(135deg, #1b285c 0%, #2563eb 100%)",
            boxShadow: "0 12px 28px rgba(37, 99, 235, 0.28)",
          }}
        >
          <Anchor size={30} color="#ffffff" />
        </div>
        <h1>{dict.appName}</h1>
        <p>{dict.tagline}</p>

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
          <div className="welcome-card-icon indigo">
            <Download size={18} />
          </div>
          <h3>{dict.welcome.checkoutTitle}</h3>
          <p>{dict.welcome.checkoutDesc}</p>
        </button>

        <button className="welcome-card" onClick={onOpenExisting}>
          <div className="welcome-card-icon">
            <FolderOpen size={18} />
          </div>
          <h3>{dict.welcome.openTitle}</h3>
          <p>{dict.welcome.openDesc}</p>
        </button>

        <button className="welcome-card" onClick={onBrowseRepo}>
          <div className="welcome-card-icon">
            <Server size={18} />
          </div>
          <h3>{dict.welcome.repoTitle}</h3>
          <p>{dict.welcome.repoDesc}</p>
        </button>

        <button className="welcome-card" onClick={onCreateDemoRepo}>
          <div className="welcome-card-icon indigo">
            <FolderPlus size={18} />
          </div>
          <h3>{dict.welcome.demoTitle}</h3>
          <p>{dict.welcome.demoDesc}</p>
        </button>
      </div>
    </div>
  );
}
