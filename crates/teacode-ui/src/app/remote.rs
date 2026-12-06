//! Remote access (Tailscale serve/share) and invites.
//!
//! Seam shared by two workstreams: the composer's slash commands call
//! `open_remote_sheet`; the Remote sheet itself is built here.

use super::*;

/// Which part of the Remote sheet to bring forward when it opens.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum RemoteFocus {
    /// Serve on the tailnet (`/ts-serve`).
    Serve,
    /// Share the open session publicly with invites (`/ts-share`).
    Share,
}

impl TeaCodeApp {
    /// Open the Remote sheet focused on `focus`. Placeholder until the sheet lands.
    pub(crate) fn open_remote_sheet(&mut self, focus: RemoteFocus, cx: &mut Context<Self>) {
        let _ = focus;
        self.toast("Remote access is coming soon", false, cx);
    }
}
