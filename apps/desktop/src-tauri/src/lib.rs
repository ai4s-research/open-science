// AI4S Workbench — Tauri 2 entry. Hosts the React frontend and supervises the
// bundled OpenCode sidecar (isolated config/data + dedicated port; killed on exit).
mod artifact_file;
mod browser;
mod computer;
mod cli_shim;
mod debug_log;
mod examples;
mod gateway;
mod git_snapshot;
mod compute;
mod jupyter;
mod kernel;
mod large_file;
mod modal;
mod model_probe;
mod preview_server;
mod project;
mod provenance;
mod acp;
mod agent_accounts;
mod runs;
mod runs_index;
mod runtime;
mod session_sync;
mod science_mcp;
mod ssh_session;
mod plan_usage;
mod plan_usage_cli;
mod plan_usage_reset;
mod status_bar;
mod terminal;
mod terminal_env;
mod terminal_probe;
mod tools;
mod usage;
#[cfg(target_os = "macos")]
mod macos;
mod updates;
mod uv;

use jupyter::JupyterState;
use kernel::KernelState;
use osd_core::provenance::ProvenanceState;
use osd_core::runs::RunState;
use osd_core::Env;
use preview_server::PreviewState;
use tauri::{AppHandle, Manager};

/// The desktop's `Env`, managed once at startup. Every core call goes through
/// it, and it is a cheap clone (one `Arc`).
pub struct EnvState(pub Env);

/// The `Env` for this app handle. Panics only if called before `setup` has
/// managed it, which no command can be.
pub(crate) fn env_of(app: &AppHandle) -> Env {
    app.state::<EnvState>().0.clone()
}

/// Build the `Env` from Tauri's own path resolution, so the desktop and `osd`
/// agree on where the data and the bundled resources are.
fn build_env(app: &AppHandle) -> Result<Env, String> {
    let data_dir = app.path().app_data_dir().map_err(|e| e.to_string())?;
    // Resources are resolved by Tauri (it knows the bundle layout on each
    // platform); the core only ever joins names onto this directory.
    let resource_dir = app.path().resource_dir().map_err(|e| e.to_string())?;
    Ok(Env::new(
        data_dir,
        resource_dir,
        app.path().document_dir().ok(),
        app.package_info().version.to_string(),
    ))
}

/// The variables Claude Code puts on the processes it starts. When the app was
/// launched from inside a Claude Code session (a `pnpm tauri dev`, an `open` it
/// ran) they leak into every terminal, sidecar and ACP agent, and a `claude`
/// started in one of our terminals takes itself for a nested child session: it
/// registers no `~/.claude/sessions/<pid>.json`, so the terminal probe never
/// sees it and `osd term read` / `--wait` treat the pane as a plain shell.
const LAUNCHING_AGENT_VARS: &[&str] = &[
    "CLAUDECODE",
    "CLAUDE_CODE_ENTRYPOINT",
    "CLAUDE_CODE_CHILD_SESSION",
    "CLAUDE_CODE_SESSION_ID",
    "CLAUDE_CODE_SESSION_ATTENDED",
    "CLAUDE_CODE_MESSAGING_SOCKET",
    "CLAUDE_CODE_MESSAGING_TOKEN",
    "CLAUDE_CODE_EXECPATH",
    "CLAUDE_PID",
    "CLAUDE_EFFORT",
];

/// Drop them before anything is spawned. Runs first in `run`, while the process
/// is still single-threaded.
fn forget_launching_agent() {
    for name in LAUNCHING_AGENT_VARS {
        std::env::remove_var(name);
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    // WebKitGTK's DMA-BUF renderer fails to hand out a GL context on a good
    // number of Linux setups (proprietary NVIDIA, VMs, some Wayland sessions).
    // The page still paints, so nothing looks broken until something asks for
    // WebGL — `canvas.getContext("webgl")` returns null and the molecule viewer
    // dies. The plain GL renderer costs nothing where dma-buf does work, so
    // prefer it by default; an explicit setting still wins.
    #[cfg(target_os = "linux")]
    if std::env::var_os("WEBKIT_DISABLE_DMABUF_RENDERER").is_none() {
        std::env::set_var("WEBKIT_DISABLE_DMABUF_RENDERER", "1");
    }
    forget_launching_agent();
    // Ask the user's shell for its PATH now, beside the rest of startup: the
    // sidecar, kernels and agents all wait on it (`enriched_path`), and an
    // interactive profile takes most of a second to answer.
    #[cfg(unix)]
    std::thread::spawn(|| {
        let _ = osd_core::runtime::login_shell_path();
    });
    tauri::Builder::default()
        // Single instance MUST be the first plugin. A second launch (or a reinstall
        // while the app is still running) focuses the existing window instead of
        // starting a second OpenCode on the same data dir (which deadlocks the DB).
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            if let Some(w) = app.get_webview_window("main") {
                let _ = w.show();
                let _ = w.set_focus();
            }
        }))
        .plugin(tauri_plugin_shell::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_clipboard_manager::init())
        .plugin(tauri_plugin_notification::init())
        // The window opens at the size it closed at. Its terminals' shells
        // outlive the app at that size, so a reopened pane needs no resize.
        // Never its visibility: a window quit while hidden would open hidden.
        .plugin(
            tauri_plugin_window_state::Builder::default()
                .with_state_flags({
                    use tauri_plugin_window_state::StateFlags;
                    StateFlags::SIZE | StateFlags::POSITION | StateFlags::MAXIMIZED | StateFlags::FULLSCREEN
                })
                .build(),
        )
        .manage(KernelState::default())
        .manage(JupyterState::default())
        .manage(PreviewState::default())
        .manage(ProvenanceState::default())
        .manage(RunState::default())
        .manage(ssh_session::SshState::default())
        .manage(status_bar::AwakeState::default())
        .manage(terminal::TerminalState::default())
        .manage(acp::AcpState::default())
        .manage(agent_accounts::AccountsState::default())
        .setup(|app| {
            // Every core call needs this, so nothing else may run before it.
            app.manage(EnvState(build_env(app.handle())?));
            // The gateway serves the real frontend, which only a live handle can
            // resolve — hence built here rather than at `manage` time.
            app.manage(gateway::state_for(app.handle()));
            // Watch the active workspace so changes made outside the app (an
            // external editor, a detached process) still enqueue a debounced
            // snapshot. Re-pointed on every workspace switch in set_workspace.
            if let Ok(ws) = runtime::workspace_dir(app.handle()) {
                git_snapshot::watch_workspace(&ws);
            }
            // Bring the remote-access gateway back up if the user left it enabled.
            gateway::autostart(app.handle());
            // Make `osd` work in a terminal without the user arranging anything:
            // the binary is already in this bundle, so all this does is put a
            // wrapper where PATH can find it. Off the main thread and idempotent.
            cli_shim::install_on_launch();
            Ok(())
        })
        // The transparent + vibrancy window loses tao's traffic-light inset on
        // some machines (tao only re-applies it from drawRect). Re-pin on the
        // events that cover launch, resize, and the in-app theme switch.
        .on_window_event(|_window, _event| {
            #[cfg(target_os = "macos")]
            if matches!(
                _event,
                tauri::WindowEvent::Focused(true)
                    | tauri::WindowEvent::Resized(_)
                    | tauri::WindowEvent::ThemeChanged(_)
            ) {
                macos::reapply_traffic_light_inset(_window);
            }
        })
        .invoke_handler(tauri::generate_handler![
            session_sync::sync_export_session,
            session_sync::sync_import_session,
            session_sync::sync_list_mirror,
            session_sync::sync_check_dir,
            session_sync::move_session_to_project,
            runtime::start_runtime,
            runtime::restart_runtime,
            runtime::runtime_started_at,
            runtime::runtime_password,
            gateway::gateway_status,
            gateway::acp_server_script,
            cli_shim::cli_shim_status,
            cli_shim::install_cli_shim,
            gateway::set_gateway_config,
            gateway::settings_answer,
            gateway::web_accounts_list,
            gateway::web_account_set,
            gateway::owner_pass_set,
            gateway::owner_pass_clear,
            gateway::owner_pass_is_set,
            gateway::web_account_delete,
            gateway::audit_query,
            gateway::publish_desktop_layout,
            gateway::publish_acp_agents,
            gateway::gateway_stop_agent,
            gateway::regenerate_gateway_token,
            runtime::stop_runtime,
            runtime::workspace_path,
            runtime::workspace_base,
            runtime::set_workspace_base,
            runtime::open_workspace_base,
            runtime::set_workspace,
            runtime::mark_session,
            runtime::new_dated_workspace,
            project::create_project,
            project::import_project,
            project::list_projects,
            project::rename_project,
            project::set_project_pinned,
            project::unlink_project_folder,
            project::delete_project,
            project::open_project_folder,
            runtime::pick_folder,
            runtime::write_export_file,
            runtime::install_skill_markdown,
            runtime::workspace_skill_names,
            runtime::adopt_workspace_skills,
            runtime::list_specialists,
            runtime::save_specialist,
            runtime::delete_specialist,
            runtime::import_opencode_login,
            runtime::runtime_failure,
            runtime::take_config_quarantine_notice,
            model_probe::probe_endpoint_models,
            model_probe::zen_models,
            model_probe::model_catalog_status,
            model_probe::model_catalog_refresh,
            model_probe::model_catalog_apply,
            runtime::remove_config_entry,
            runtime::read_opencode_config,
            runtime::patch_opencode_config,
            jupyter::jupyter_status,
            jupyter::setup_jupyter,
            jupyter::start_jupyter,
            runtime::configure_opencode,
            runtime::get_approval_mode,
            runtime::set_approval_mode,
            runtime::read_memory,
            runtime::write_memory,
            runtime::append_memory,
            runtime::get_memory_enabled,
            runtime::set_memory_enabled,
            runtime::get_agent_models,
            runtime::set_agent_model,
            runtime::get_agent_variants,
            runtime::set_agent_variant,
            runtime::get_proxy_setting,
            runtime::set_proxy_setting,
            runtime::get_mirror_setting,
            runtime::set_mirror_setting,
            browser::agent_browser_bin,
            browser::browser_mcp_bin,
            browser::agent_browser_profiles,
            browser::close_agent_browser,
            browser::detect_chrome,
            browser::detect_user_browser,
            browser::setup_browser_chrome,
            computer::computer_use_status,
            computer::open_computer_use_permissions,
            kernel::kernel_execute,
            kernel::kernel_reset,
            kernel::python_interpreter,
            kernel::set_python_path,
            artifact_file::read_artifact,
            artifact_file::open_path,
            artifact_file::reveal_path,
            artifact_file::absolute_path,
            artifact_file::resolve_artifact,
            artifact_file::locate_local_path,
            artifact_file::save_text_file,
            artifact_file::open_url,
            artifact_file::add_files_to_workspace,
            artifact_file::add_text_to_workspace,
            artifact_file::add_binary_to_workspace,
            artifact_file::add_paths_to_workspace,
            artifact_file::discard_workspace_file,
            artifact_file::list_notebooks,
            artifact_file::list_dir,
            artifact_file::write_workspace_file,
            provenance::record_provenance,
            provenance::list_provenance,
            provenance::read_env_lockfile,
            usage::agent_usage,
            usage::detect_commands,
            terminal::terminal_open,
            terminal::terminal_write,
            terminal::terminal_resize,
            terminal::terminal_claim,
            terminal::terminal_release,
            terminal::terminal_close,
            terminal::terminal_subscribe,
            terminal::terminal_probe,
            terminal::terminal_respawn,
            terminal::clipboard_file_paths,
            terminal_env::terminal_env_prune,
            runs::record_run,
            runs::list_runs,
            runs::read_run_log,
            runs_index::query_runs_cmd,
            science_mcp::science_mcp_python,
            science_mcp::setup_science_mcp,
            examples::install_example,
            git_snapshot::commit_workspace_snapshot,
            compute::list_ssh_hosts,
            compute::compute_machines,
            compute::add_compute_machine,
            compute::remove_compute_machine,
            compute::compute_probe,
            compute::compute_jobs,
            compute::compute_cancel,
            ssh_session::ssh_connect,
            ssh_session::ssh_answer,
            ssh_session::ssh_disconnect,
            ssh_session::ssh_sessions,
            ssh_session::ssh_sharing_supported,
            plan_usage::plan_usage,
            status_bar::system_resources,
            status_bar::listening_ports,
            status_bar::awake_hold,
            status_bar::awake_active,
            acp::acp_start,
            acp::acp_send,
            acp::acp_stop,
            acp::acp_running,
            agent_accounts::agent_accounts,
            agent_accounts::agent_account_login,
            agent_accounts::agent_account_relogin,
            agent_accounts::agent_account_login_input,
            agent_accounts::agent_account_login_cancel,
            agent_accounts::agent_account_remove,
            agent_accounts::agent_account_home,
            agent_accounts::agent_account_select,
            modal::modal_status,
            preview_server::preview_url,
            large_file::probe_large_file,
            tools::detect_tools,
            updates::latest_release,
            debug_log::log_debug
        ])
        .build(tauri::generate_context!())
        .expect("error while building AI4S Workbench")
        .run(|app, event| {
            // Clean up on exit. macOS Cmd+Q / Quit terminates via RunEvent::Exit
            // (ExitRequested is not always delivered), so handle BOTH — otherwise
            // the OpenCode sidecar / kernel / Jupyter orphan on every quit. The
            // cleanup is idempotent, so running on both is safe.
            if matches!(event, tauri::RunEvent::ExitRequested { .. } | tauri::RunEvent::Exit) {
                browser::close_agent_browser_on_exit();
                runtime::kill_child(env_of(app).runtime());
                kernel::kill_kernel(&app.state::<KernelState>());
                jupyter::kill_jupyter(&app.state::<JupyterState>());
                gateway::shutdown(app, app.state::<osd_core::gateway::GatewayState>().inner());
                // An authenticated ssh channel must not outlive the app that
                // opened it (#73) — the master lives past our exit otherwise.
                ssh_session::shutdown(app);
                // An ACP agent child must not outlive the window that started it.
                acp::shutdown(app);
                agent_accounts::shutdown(app);
                // Terminals are left running on purpose: they live in the
                // terminal host, and the next app reattaches them (terminal.rs).
                status_bar::shutdown(&app.state::<status_bar::AwakeState>());
                // A child webview is a native view over the window; it does not
                // go away with the React tree that asked for it.
            }
        });
}
