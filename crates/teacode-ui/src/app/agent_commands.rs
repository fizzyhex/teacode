//! Vendor agents' own slash commands (`agentCommands.list`): offered in the
//! `/` picker after teacode's, for a session whose agent is that vendor's.
//! Picking one types `/name ` into the composer; sending passes it to the
//! agent as its own command.

use super::*;
use crate::protocol::AgentCommand;

/// Most command rows drawn at once: typing narrows the rest.
pub(super) const MAX_COMMAND_ROWS: usize = 50;

/// One command with its lower-cased name and description, made once per
/// catalog update so filtering a thousand stays fast while typing.
#[derive(Clone, Debug)]
pub(super) struct CatalogEntry {
    pub cmd: AgentCommand,
    name_lc: String,
    desc_lc: String,
}

#[derive(Default)]
pub(super) struct CommandCatalog {
    by_provider: HashMap<String, Rc<Vec<CatalogEntry>>>,
}

impl CommandCatalog {
    pub fn set(&mut self, provider: String, commands: Vec<AgentCommand>) {
        let mut seen = std::collections::HashSet::new();
        let entries: Vec<CatalogEntry> = commands
            .into_iter()
            .filter(|c| !c.name.trim().is_empty() && seen.insert(c.name.to_lowercase()))
            .map(|cmd| CatalogEntry {
                name_lc: cmd.name.trim_start_matches('/').to_lowercase(),
                desc_lc: cmd.description.to_lowercase(),
                cmd: AgentCommand { name: cmd.name.trim_start_matches('/').to_string(), ..cmd },
            })
            .collect();
        if entries.is_empty() {
            self.by_provider.remove(&provider);
        } else {
            self.by_provider.insert(provider, Rc::new(entries));
        }
    }

    pub fn set_all(&mut self, all: HashMap<String, Vec<AgentCommand>>) {
        self.by_provider.clear();
        for (provider, commands) in all {
            self.set(provider, commands);
        }
    }

    pub fn get(&self, provider: &str) -> Option<Rc<Vec<CatalogEntry>>> {
        self.by_provider.get(provider).cloned()
    }
}

/// The catalog entries matching `query` (prefix of the name, then substring
/// of it, then of the description; catalog order within each), leaving out
/// names in `taken` (teacode's own commands win), at most `limit`.
pub(super) fn filter_agent_commands<'a>(entries: &'a [CatalogEntry], query: &str, taken: &[&str], limit: usize) -> Vec<&'a CatalogEntry> {
    let q = query.trim().to_lowercase();
    let mut buckets: [Vec<&CatalogEntry>; 3] = [Vec::new(), Vec::new(), Vec::new()];
    for e in entries {
        if taken.iter().any(|t| t.eq_ignore_ascii_case(&e.name_lc)) {
            continue;
        }
        let rank = if e.name_lc.starts_with(&q) {
            0
        } else if e.name_lc.contains(&q) {
            1
        } else if e.desc_lc.contains(&q) {
            2
        } else {
            continue;
        };
        buckets[rank].push(e);
        if rank == 0 && buckets[0].len() >= limit {
            break;
        }
    }
    buckets.into_iter().flatten().take(limit).collect()
}

impl TeaCodeApp {
    pub(super) fn apply_agent_commands(&mut self, val: Value) {
        if let Ok(all) = serde_json::from_value::<HashMap<String, Vec<AgentCommand>>>(val) {
            self.composer_x.commands.set_all(all);
        }
        self.add_demo_agent_commands();
    }

    pub(super) fn add_demo_agent_commands(&mut self) {
        if mesh_demo::is_demo_mesh() && self.composer_x.commands.get("claude-code").is_none() {
            self.composer_x.commands.set("claude-code".into(), mesh_demo::demo_agent_commands());
        }
    }

    /// The vendor agent the draft goes to (a local provider id), whose own
    /// commands the `/` picker offers: the draft's leading pill or mention,
    /// else the session's active agent, else the default model. A linked
    /// device's (`remote:`) agent has none here.
    pub(super) fn draft_agent_provider(&self, draft: &str) -> Option<String> {
        let leading = self.leading_mentions_from_input(draft).into_iter().next();
        let from_mention = |m: &Mention| {
            m.provider.clone().or_else(|| self.mention_for(&m.agent).0.map(|x| x.provider.clone()))
        };
        let provider = leading
            .as_ref()
            .and_then(from_mention)
            .or_else(|| self.active_detail().and_then(|d| d.active_agents.first()).and_then(from_mention))
            .or_else(|| self.target_model_for_composer(draft).map(|m| m.provider.clone()))?;
        (!provider.starts_with("remote:")).then_some(provider)
    }

    /// The commands of the agent the draft goes to, if it has any.
    pub(super) fn draft_agent_commands(&self, draft: &str) -> Option<(String, Rc<Vec<CatalogEntry>>)> {
        let provider = self.draft_agent_provider(draft)?;
        let cmds = self.composer_x.commands.get(&provider)?;
        Some((provider, cmds))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn cmd(name: &str, desc: &str) -> AgentCommand {
        AgentCommand { name: name.into(), description: desc.into(), argument_hint: None }
    }

    #[test]
    fn ranks_prefix_then_substring_then_description_and_dedupes() {
        let mut c = CommandCatalog::default();
        c.set("claude-code".into(), vec![
            cmd("review", "Review a pull request"),
            cmd("pr-comments", "Get comments from a PR"),
            cmd("compact", "Clear history but keep a summary"),
            cmd("/init", "Initialize a CLAUDE.md"),
            cmd("review", "duplicate"),
        ]);
        let e = c.get("claude-code").unwrap();
        assert_eq!(e.len(), 4);
        let names = |q: &str| filter_agent_commands(&e, q, &["compact"], 50).iter().map(|x| x.cmd.name.clone()).collect::<Vec<_>>();
        assert_eq!(names(""), vec!["review", "pr-comments", "init"]);
        assert_eq!(names("pr"), vec!["pr-comments"]);
        assert_eq!(names("pull"), vec!["review"]);
        assert_eq!(names("it"), vec!["init"]);
        assert_eq!(names("re"), vec!["review"]);
        assert!(names("compact").is_empty());
    }

    #[test]
    fn a_thousand_commands_cap_rows() {
        let mut c = CommandCatalog::default();
        c.set("x".into(), (0..1000).map(|i| cmd(&format!("cmd-{i}"), "d")).collect());
        let e = c.get("x").unwrap();
        assert_eq!(filter_agent_commands(&e, "", &[], MAX_COMMAND_ROWS).len(), MAX_COMMAND_ROWS);
        assert_eq!(filter_agent_commands(&e, "cmd-99", &[], MAX_COMMAND_ROWS).len(), 11);
    }
}
