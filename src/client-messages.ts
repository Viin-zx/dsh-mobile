export type MobileControlLocale = 'it' | 'en' | 'zh'

export const MOBILE_CONTROL_MESSAGES = {
  en: {
    mobileAccess: 'Mobile access', collapseMobileAccess: 'Collapse Mobile access', downloadAndroid: 'Download latest Android app', downloadAndroidVersion: 'Download latest Android app · v{version}',    downloadAndroidVersionSize: 'Download latest Android app · v{version} · {size} MB',  downloadAndroidAria: 'Download the latest Android app', downloadAndroidVersionAria: 'Download Android app v{version}', updatePlugin: 'Update plugin', updatePluginAria: 'Update Mauwork to v{version}', updatingPlugin: 'Updating…', pluginUpdatedRestart: 'Updated to v{version}. Restart DSH to apply it.', pluginUpdateFailed: 'Update failed: {error}', updateTo: 'Update to v{version}', updateNotice: 'Restart DSH after installing. Existing apps and paired devices need no re-pairing; unsure about the desktop version? Check the README compatibility table.', updateNotesEmpty: 'No release notes fetched — updating is still fine; full details on the GitHub Release page.', updateNow: 'Update now', updateLater: 'Not now',
    lan: 'Local network',  remote: 'Remote', lanAccess: 'Local network access',  browserAccess: 'Browser access',  loadingStatus: 'Loading status…',
    generateCopyKey: 'Generate pairing QR code', copyPairLink: 'Copy pairing link', connectedDevices: 'Connected devices', pairingQr: 'Pairing QR code',





    lanOn: 'Local network access is on.', lanOff: 'Local network access is off.',   qrGenerated: 'LAN QR code generated. Scan it from the app.', qrPlaceholder: 'Tap “Generate pairing QR code” to show the pairing QR.',     pairingExpires: 'Pairing QR valid until {time}. Regenerating invalidates the old code.', pairingExpired: 'The pairing QR has expired. Generate a new one.',             enableLan: 'Enable local network access', disableLan: 'Disable local network access',
    keyGenerationFailed: 'Could not generate a pairing key.',  linkCopied: 'Pairing link copied. Send it to the phone and paste it into the app or open it in a browser.', copySecret: 'Copy {kind}: {value}',  pairingLink: 'pairing link', noDevices: 'No connected devices.',  device: 'Device',
    ready: 'Ready',


                      requestFailed: 'Request failed: {error}', pluginNotActive: 'The plugin is not active. If it was just installed or removed, restart DSH and reload this page.', wsPathsTitle: 'Third-party WebSocket paths', wsPathsIntro: 'When an installed plugin cannot connect (say a sidebar terminal or a live panel), it is usually because its connection paths have not been approved yet. Everything that needs your attention is listed below — one click on “Allow” fixes it.', wsPathsPlaceholder: '/sidebar/ws/terminal', wsPathsAdd: 'Allow path', wsPathsRemove: 'Remove', wsPathsEmpty: 'Nothing to configure right now. If a plugin cannot connect later, one-click options appear here.', wsPathsInvalid: 'Enter an exact path starting with / (no query string).', wsPathsDetected: 'A plugin connection was blocked — press Allow to let it through', wsPathsAllow: 'Allow', wsPathsAllowAll: 'Allow all', wsPathsGroupMeta: '{n} paths · blocked {m} times', wsPathsNewBlocked: 'New blocked third-party connections — open diagnostics to review', wsPathsAdvancedToggle: 'Add paths manually (advanced)', wsPathsAnnounce: '{n} plugin connections waiting to be approved', wsPathsAdvancedHint: 'Manual entries are rarely necessary: use the buttons above. Only fill this in when you know the exact path.'
  },
  it: {
    mobileAccess: 'Accesso mobile', collapseMobileAccess: 'Riduci Accesso mobile', downloadAndroid: 'Scarica l’ultima app Android', downloadAndroidVersion: 'Scarica l’ultima app Android · v{version}',    downloadAndroidVersionSize: 'Scarica l’ultima app Android · v{version} · {size} MB',  downloadAndroidAria: 'Scarica l’ultima app Android', downloadAndroidVersionAria: 'Scarica l’app Android v{version}', updatePlugin: 'Aggiorna plugin', updatePluginAria: 'Aggiorna Mauwork alla v{version}', updatingPlugin: 'Aggiornamento…', pluginUpdatedRestart: 'Aggiornato alla v{version}. Riavvia DSH per applicarlo.', pluginUpdateFailed: 'Aggiornamento non riuscito: {error}', updateTo: 'Aggiorna alla v{version}', updateNotice: 'Riavvia DSH dopo l’installazione. Le app esistenti e i dispositivi già associati non richiedono ri-associazione; in caso di dubbi sulla versione desktop, consulta la tabella di compatibilità nel README.', updateNotesEmpty: 'Note di rilascio non recuperate — l’aggiornamento resta possibile; dettagli nella pagina Release su GitHub.', updateNow: 'Aggiorna ora', updateLater: 'Non ora',
    lan: 'Rete locale',  remote: 'Remoto', lanAccess: 'Accesso rete locale',  browserAccess: 'Accesso browser',  loadingStatus: 'Lettura stato…',
    generateCopyKey: 'Genera codice QR di abbinamento', copyPairLink: 'Copia link di abbinamento', connectedDevices: 'Dispositivi connessi', pairingQr: 'Codice QR di abbinamento',

    lanOn: 'Accesso dalla rete locale attivo.', lanOff: 'Accesso dalla rete locale disattivato.',   qrGenerated: 'Codice QR LAN generato. Scansionalo dall’app.', qrPlaceholder: 'Tocca «Genera codice QR di abbinamento» per mostrare il QR.',     pairingExpires: 'QR di abbinamento valido fino a {time}. Rigenerare invalida il vecchio codice.', pairingExpired: 'Il QR di abbinamento è scaduto. Generane uno nuovo.',             enableLan: 'Attiva accesso rete locale', disableLan: 'Disattiva accesso rete locale', keyGenerationFailed: 'Impossibile generare la chiave di abbinamento.',  linkCopied: 'Link di abbinamento copiato. Invialo al telefono e incollalo nell’app oppure aprilo nel browser.', copySecret: 'Copia {kind}: {value}',  pairingLink: 'link di abbinamento', noDevices: 'Nessun dispositivo connesso.',  device: 'Dispositivo', ready: 'Pronto',

                      requestFailed: 'Richiesta non riuscita: {error}', pluginNotActive: 'Il plugin non è attivo. Se è stato appena installato o rimosso, riavvia DSH e ricarica la pagina.', wsPathsTitle: 'Percorsi WebSocket di terze parti', wsPathsIntro: 'Quando un plugin installato non riesce a connettersi (per esempio un terminale laterale o un pannello live), di solito è perché i suoi percorsi di connessione non sono ancora stati approvati. Tutto ciò che richiede attenzione è elencato qui sotto: un clic su “Consenti” risolve.', wsPathsPlaceholder: '/sidebar/ws/terminal', wsPathsAdd: 'Consenti percorso', wsPathsRemove: 'Rimuovi', wsPathsEmpty: 'Non serve configurare nulla per ora. Se in seguito un plugin non riesce a connettersi, qui compariranno opzioni con un clic.', wsPathsInvalid: 'Inserisci un percorso esatto che inizi con / (senza query).', wsPathsDetected: 'Una connessione di un plugin è stata bloccata — premi Consenti per lasciarla passare', wsPathsAllow: 'Consenti', wsPathsAllowAll: 'Consenti tutti', wsPathsGroupMeta: '{n} percorsi · bloccati {m} volte', wsPathsNewBlocked: 'Nuove connessioni di terze parti bloccate — apri la diagnostica', wsPathsAdvancedToggle: 'Aggiungi percorsi manualmente (avanzato)', wsPathsAnnounce: '{n} connessioni di plugin in attesa di approvazione', wsPathsAdvancedHint: 'Le voci manuali servono raramente: usa i pulsanti qui sopra. Compila solo se conosci il percorso esatto.'
  },
  zh: {} as Record<string, string>,
  } satisfies Record<MobileControlLocale, Record<string, string>>

Object.assign(MOBILE_CONTROL_MESSAGES.zh, {
  pairingAdvanced: '其他配对方式（二维码 / 链接）',
  pairingAdvancedHint: '推荐在手机上登录同一账号，从「我的电脑」直接连接。二维码与配对链接适合未登录或临时使用的手机。',
  mobileAccess: '移动访问', collapseMobileAccess: '收起移动访问', downloadAndroid: '下载最新 Android App', downloadAndroidVersion: '下载最新 Android App · v{version}',    downloadAndroidVersionSize: '下载最新 Android App · v{version} · {size} MB',  downloadAndroidAria: '下载最新版 Android App', downloadAndroidVersionAria: '下载 Android App v{version}', updatePlugin: '更新插件', updatePluginAria: '将 Mauwork 更新至 v{version}', updatingPlugin: '正在更新…', pluginUpdatedRestart: '插件已更新至 v{version}，重启 DSH 后生效。', pluginUpdateFailed: '更新失败：{error}', updateTo: '更新到 v{version}', updateNotice: '安装后需重启 DSH。现有 App 与已配对设备无需重新配对；电脑端版本不确定时，先对照 README 兼容表。', updateNotesEmpty: '未取到最新版更新说明，仍可继续更新；详情见 GitHub Release 页。', updateNow: '立即更新', updateLater: '暂不', lan: '局域网',  remote: '远程', lanAccess: '局域网访问',  browserAccess: '浏览器访问',  loadingStatus: '正在读取状态…',
  generateCopyKey: '生成配对二维码', copyPairLink: '复制配对链接', connectedDevices: '已连接设备', pairingQr: '配对二维码',

           lanOn: '局域网访问已开启。', lanOff: '局域网访问已关闭。',   qrGenerated: '局域网二维码已生成，用 App 扫描。', qrPlaceholder: '点击「生成配对二维码」显示配对二维码。',     pairingExpires: '配对二维码有效期至 {time}。重新生成会使旧码失效。', pairingExpired: '配对二维码已过期，请重新生成。',             enableLan: '开启局域网访问', disableLan: '关闭局域网访问', keyGenerationFailed: '无法生成配对密钥。',  linkCopied: '配对链接已复制，发给手机后 App 粘贴或浏览器打开即可配对。', copySecret: '请复制{kind}：{value}',  pairingLink: '配对链接', noDevices: '暂无已连接设备。',  device: '设备', ready: '已就绪',


                    requestFailed: '请求失败：{error}', pluginNotActive: '插件尚未生效。若刚安装或移除插件，请重启 DSH 后刷新页面。', wsPathsTitle: '第三方 WebSocket 路径', wsPathsIntro: '插件（如侧边栏终端、实时面板）连不上时，通常是它的连接路径还没放行。下面列出需要处理的项，点「允许」即可。', wsPathsPlaceholder: '/sidebar/ws/terminal', wsPathsAdd: '允许该路径', wsPathsRemove: '移除', wsPathsEmpty: '目前无需任何设置。以后有插件连不上，会在这里出现可一键放行的选项。', wsPathsInvalid: '请输入以 / 开头的确切路径（不带 query）。', wsPathsDetected: '有插件连接被拦截——点「允许」放行', wsPathsAllow: '允许', wsPathsAllowAll: '全部允许', wsPathsGroupMeta: '{n} 条路径 · 共拦截 {m} 次', wsPathsNewBlocked: '发现被拦截的第三方连接，去诊断页查看', wsPathsAdvancedToggle: '手动添加路径（高级）', wsPathsAnnounce: '{n} 条插件连接等待放行', wsPathsAdvancedHint: '通常不需要手动填写：用上方按钮即可。只有当你确切知道所需路径时才填。'
})

Object.assign(MOBILE_CONTROL_MESSAGES.en, {
  loopbackPairCopy: 'Copy loopback pairing link',
  loopbackTunnelTitle: 'Loopback tunnel · Advanced',
  loopbackTunnelHelp: 'Accept the gateway through a local tunnel you run yourself, such as an frp stcp visitor on the phone, without exposing a public port. The certificate also covers 127.0.0.1 and ::1 and only those two exact origins are added; Origin, CSRF, network and credential checks are unchanged. By default the tunnel binds the gateway port; if your visitor uses another port, set it below.',

  loopbackTunnelPortLabel: 'Tunnel port',
  loopbackTunnelPortHint: 'The port your tunnel visitor is bound to. Keep the gateway port unless your visitor uses a different one.',
  loopbackTunnelPortInvalid: 'Enter a port between 1 and 65535.',
  loopbackTunnelPortApply: 'Apply port',
  loopbackTunnelOn: 'Enabled',
  loopbackTunnelOff: 'Disabled',
  loopbackTunnelRisk: 'While enabled, any app on the phone can reach 127.0.0.1:{port}. Pairing credentials are still required, but the operating system provides no isolation. Enable this only when you control that device and the tunnel.',
  loopbackTunnelUnavailable: 'Available only with managed LAN setup.',
  loopbackTunnelRestart: 'Saved. Restart DSH or rebind the LAN to apply; the certificate and accepted origins are fixed when the listener starts.',
  loopbackTunnelInvalid: 'Could not save the loopback tunnel setting.',
  loopbackTunnelFailed: 'Could not load the loopback tunnel setting.',
  trustedNetworksTitle: 'Additional trusted networks · Advanced', trustedNetworksHelp: 'Keep the LAN subnet and explicitly add only networks you control, such as a routed WireGuard subnet. Device pairing and HTTPS are still required. Separate CIDRs with spaces, commas, or newlines.', trustedNetworksLabel: 'Additional source networks', trustedNetworksSave: 'Save networks', trustedNetworksUnavailable: 'Available only with managed LAN setup.', trustedNetworksRestart: 'Saved. Restart DSH to apply; existing connections are not interrupted now.', trustedNetworksWindows: 'On Windows, the firewall must also allow these source networks; the default rule allows LocalSubnet only.', trustedNetworksFailed: 'Could not read this setting. Retry after reopening this section.', trustedNetworksInvalid: 'Could not save. Enter valid network CIDRs, for example 11.24.0.0/24, and check that DSH can write its private setup file.',












})
Object.assign(MOBILE_CONTROL_MESSAGES.it, {
  loopbackPairCopy: 'Copia il link di associazione loopback',
  loopbackTunnelTitle: 'Tunnel di loopback · Avanzate',
  loopbackTunnelHelp: "Accetta il gateway tramite un tunnel locale che gestisci tu, per esempio un visitatore frp stcp sul telefono, senza esporre una porta pubblica. Il certificato copre anche 127.0.0.1 e ::1 e vengono aggiunte solo queste due origini esatte; i controlli di Origin, CSRF, rete e credenziali restano invariati. Per impostazione predefinita il tunnel usa la porta del gateway; se il visitatore ne usa un'altra, indicala qui sotto.",

  loopbackTunnelPortLabel: 'Porta del tunnel',
  loopbackTunnelPortHint: 'La porta su cui è in ascolto il tuo visitatore del tunnel. Mantieni la porta del gateway se il visitatore non ne usa un’altra.',
  loopbackTunnelPortInvalid: 'Inserisci una porta tra 1 e 65535.',
  loopbackTunnelPortApply: 'Applica porta',
  loopbackTunnelOn: 'Attivo',
  loopbackTunnelOff: 'Disattivo',
  loopbackTunnelRisk: "Mentre è attivo, qualsiasi app sul telefono può raggiungere 127.0.0.1:{port}. Servono comunque le credenziali di associazione, ma il sistema operativo non offre isolamento. Attivalo solo se controlli quel dispositivo e il tunnel.",
  loopbackTunnelUnavailable: 'Disponibile solo con la configurazione LAN gestita.',
  loopbackTunnelRestart: "Salvato. Riavvia DSH o riassocia la LAN per applicare; certificato e origini accettate sono fissati all'avvio del listener.",
  loopbackTunnelInvalid: 'Impossibile salvare il tunnel di loopback.',
  loopbackTunnelFailed: 'Impossibile caricare il tunnel di loopback.',
  trustedNetworksTitle: 'Reti attendibili aggiuntive · Avanzate', trustedNetworksHelp: 'Mantieni la sottorete LAN e aggiungi solo reti che controlli, come una sottorete WireGuard instradata. Abbinamento e HTTPS restano obbligatori. Separa i CIDR con spazi, virgole o righe nuove.', trustedNetworksLabel: 'Reti sorgenti aggiuntive', trustedNetworksSave: 'Salva reti', trustedNetworksUnavailable: 'Disponibile solo con la configurazione LAN gestita.', trustedNetworksRestart: 'Salvato. Riavvia DSH per applicare; le connessioni attuali non vengono interrotte.', trustedNetworksWindows: 'Su Windows anche il firewall deve consentire queste reti sorgenti; la regola predefinita consente solo LocalSubnet.', trustedNetworksFailed: 'Impossibile leggere questa impostazione. Riapri la sezione e riprova.', trustedNetworksInvalid: 'Salvataggio non riuscito. Inserisci CIDR validi, ad esempio 11.24.0.0/24, e verifica che DSH possa scrivere il file privato di configurazione.',












})
Object.assign(MOBILE_CONTROL_MESSAGES.zh, {


  loopbackPairCopy: '复制回环配对链接',
  loopbackTunnelTitle: '回环隧道接入 · 高级',
  loopbackTunnelHelp: '允许经你自己运行的本地隧道接入网关，例如手机上的 frp stcp visitor，不需要暴露公网端口。证书会额外覆盖 127.0.0.1 与 ::1，并且只追加这两个精确 Origin；Origin、CSRF、网段与凭据校验都不变。默认与网关端口相同；若你的隧道客户端用别的端口，在下方填写。',

  loopbackTunnelPortLabel: '隧道端口',
  loopbackTunnelPortHint: '你运行的隧道客户端绑定的端口。除非隧道用的是别的端口，否则保持网关端口即可。',
  loopbackTunnelPortInvalid: '请填写 1 到 65535 之间的端口。',
  loopbackTunnelPortApply: '应用端口',
  loopbackTunnelOn: '已开启',
  loopbackTunnelOff: '已关闭',
  loopbackTunnelRisk: '开启期间，手机上的任何 App 都能访问 127.0.0.1:{port}。仍然需要配对凭据才能登录，但操作系统不提供隔离。仅在你同时掌控该设备与隧道时开启。',
  loopbackTunnelUnavailable: '仅托管局域网配置支持此设置。',
  loopbackTunnelRestart: '已保存。重启 DSH 或重新绑定局域网后生效；证书与接受的 Origin 在监听启动时固定。',
  loopbackTunnelInvalid: '无法保存回环隧道设置。',
  loopbackTunnelFailed: '无法读取回环隧道设置。',
  trustedNetworksTitle: '额外可信网段 · 高级', trustedNetworksHelp: '保留当前局域网网段，只追加你可控的网络，例如路由接入的 WireGuard 网段。配对与 HTTPS 校验仍然保留。每行一个 CIDR，也可用空格或逗号分隔。', trustedNetworksLabel: '额外允许的来源网段', trustedNetworksSave: '保存网段', trustedNetworksUnavailable: '仅托管局域网配置支持此设置。', trustedNetworksRestart: '已保存，重启 DSH 后生效；不会立即中断当前连接。', trustedNetworksWindows: 'Windows 防火墙也需要放行这些来源网段；默认规则只允许 LocalSubnet。', trustedNetworksFailed: '暂时无法读取设置，请重新打开此区域后重试。', trustedNetworksInvalid: '保存失败。请填写有效的网络 CIDR，例如 11.24.0.0/24，并确认 DSH 可写入私有配置文件。',










})

Object.assign(MOBILE_CONTROL_MESSAGES.en, {
  lanSetupTitle: 'Finish local network setup', lanSetupIntro: 'Choose the network shared by this computer and your phone. Mauwork creates private certificates only after you confirm.', lanSetupNetwork: 'Computer network', lanSetupChooseNetwork: 'Choose a network', lanSetupRecommended: 'Recommended', lanSetupNoNetworks: 'No private Wi-Fi or Ethernet address was found. Connect this computer to the local network, then scan again.', lanSetupRefresh: 'Scan again', lanSetupFirewallNote: 'Windows may request administrator approval for two inbound rules limited to the local subnet.', lanSetupConfigure: 'Configure local network', lanSetupConfiguring: 'Creating private certificates and local network rules…', lanSetupRequired: 'Local network setup has not been completed. Choose a network above to continue.', lanSetupRestart: 'Setup complete for {origin}. Restart DSH once to start local network access.', lanSetupFailed: 'Setup was not completed. Existing firewall rules were retained when possible. Approve the Windows prompt and retry; if it still fails, check dsh-mobile.log for the exact firewall error.',
  lanChangeTitle: 'Change network', lanChangeIntro: 'Move local network access to another interface. The private CA and paired devices are kept; connected phones reconnect with the new address.', lanChangeSelect: 'New network', lanChangeRefresh: 'Scan again', lanChangeConfirm: 'Change network', lanChangeBusy: 'Changing network…', lanChangeOk: 'Network saved. If local access is stopped, enable it before connecting to the new address.', lanChangeOkDisconnected: 'Network changed and the listener restarted. Connected phones were disconnected; generate a new pairing QR to reconnect.', lanChangeCurrent: 'current', lanChangeUnchanged: 'That is already the current network.', lanChangeUnavailable: 'That network is no longer available. Scan again.', lanChangeUnsupported: 'This setup uses a fixed address, so it cannot change networks here.', lanChangeFailed: 'The change did not complete. Refresh the status before retrying; the previous configuration may have been restored.', lanChangeRefreshFailed: 'Could not refresh network status. A submitted change may have completed; check the current status before retrying.', lanChangeRecoveryRequired: 'The previous network could not be restored. Check local network configuration before enabling access again.'
  })
Object.assign(MOBILE_CONTROL_MESSAGES.it, {
  lanSetupTitle: 'Completa la configurazione della rete locale', lanSetupIntro: 'Scegli la rete condivisa da questo computer e dal telefono. Mauwork crea certificati privati solo dopo la conferma.', lanSetupNetwork: 'Rete del computer', lanSetupChooseNetwork: 'Scegli una rete', lanSetupRecommended: 'Consigliata', lanSetupNoNetworks: 'Nessun indirizzo Wi-Fi o Ethernet privato trovato. Collega il computer alla rete locale e ripeti la ricerca.', lanSetupRefresh: 'Cerca di nuovo', lanSetupFirewallNote: 'Windows può richiedere l’approvazione amministratore per due regole in ingresso limitate alla sottorete locale.', lanSetupConfigure: 'Configura rete locale', lanSetupConfiguring: 'Creazione dei certificati privati e delle regole di rete locale…', lanSetupRequired: 'La configurazione della rete locale non è completa. Scegli una rete qui sopra per continuare.', lanSetupRestart: 'Configurazione completata per {origin}. Riavvia DSH una volta per attivare l’accesso locale.', lanSetupFailed: 'Configurazione non completata. Le regole firewall esistenti sono state mantenute quando possibile. Approva la richiesta di Windows e riprova; se fallisce ancora, controlla dsh-mobile.log per l’errore esatto.',
  lanChangeTitle: 'Cambia rete', lanChangeIntro: 'Sposta l’accesso alla rete locale su un’altra interfaccia. La CA privata e i dispositivi abbinati restano; i telefoni collegati si riconnettono con il nuovo indirizzo.', lanChangeSelect: 'Nuova rete', lanChangeRefresh: 'Cerca di nuovo', lanChangeConfirm: 'Cambia rete', lanChangeBusy: 'Cambio della rete…', lanChangeOk: 'Rete salvata. Se l’accesso locale è disattivato, attivalo prima di collegarti al nuovo indirizzo.', lanChangeOkDisconnected: 'Rete cambiata e listener riavviato. I telefoni collegati sono stati disconnessi; genera un nuovo QR di abbinamento per riconnetterti.', lanChangeCurrent: 'attuale', lanChangeUnchanged: 'Questa è già la rete attuale.', lanChangeUnavailable: 'La rete non è più disponibile. Cerca di nuovo.', lanChangeUnsupported: 'Questa configurazione usa un indirizzo fisso: non può cambiare rete qui.', lanChangeFailed: 'Cambio non completato. Aggiorna lo stato prima di riprovare; la configurazione precedente potrebbe essere stata ripristinata.', lanChangeRefreshFailed: 'Impossibile aggiornare lo stato. Una modifica inviata potrebbe essere stata completata; verifica prima di riprovare.', lanChangeRecoveryRequired: 'Impossibile ripristinare la rete precedente. Controlla la configurazione locale prima di riattivare l’accesso.'
  })
Object.assign(MOBILE_CONTROL_MESSAGES.zh, {
  lanSetupTitle: '完成局域网配置', lanSetupIntro: '选择电脑与手机共同使用的网络。确认后才会生成私有证书，不会在安装时自动开放端口。', lanSetupNetwork: '电脑当前网络', lanSetupChooseNetwork: '请选择网络', lanSetupRecommended: '推荐', lanSetupNoNetworks: '未找到可用的私有 Wi-Fi 或以太网地址。请先让电脑接入局域网，然后重新扫描。', lanSetupRefresh: '重新扫描', lanSetupFirewallNote: 'Windows 可能请求管理员授权，仅创建两条限本地子网访问的入站规则。', lanSetupConfigure: '完成配置', lanSetupConfiguring: '正在生成私有证书并配置局域网规则…', lanSetupRequired: '尚未完成局域网配置，请选择上方网络继续。', lanSetupRestart: '已为 {origin} 完成配置。请重启一次 DSH，局域网访问会自动开启。', lanSetupFailed: '配置未完成。原有防火墙规则已尽量保留；请允许 Windows 授权提示后重试，若仍失败请查看 dsh-mobile.log 中的具体错误。',
  lanChangeTitle: '更换网络', lanChangeIntro: '把局域网访问切换到另一块网卡。私有 CA 与已配对设备都会保留，已连接的手机需要用新地址重新连接。', lanChangeSelect: '新网络', lanChangeRefresh: '重新扫描', lanChangeConfirm: '更换网络', lanChangeBusy: '正在更换网络…', lanChangeOk: '网络配置已保存。若局域网访问已关闭，请开启后再用新地址连接。', lanChangeOkDisconnected: '网络已更换并重启监听，已连接的手机已断开；请生成新的配对二维码重新连接。', lanChangeCurrent: '当前', lanChangeUnchanged: '这已经是当前网络。', lanChangeUnavailable: '该网络已不可用，请重新扫描。', lanChangeUnsupported: '当前配置使用固定地址，无法在这里更换网络。', lanChangeFailed: '更换未完成。请先刷新状态再决定是否重试；先前配置可能已恢复。', lanChangeRefreshFailed: '无法刷新网络状态，已提交的更换可能已完成；请先确认当前状态，不要重复提交。', lanChangeRecoveryRequired: '无法恢复先前网络，请先检查局域网配置，再决定是否重新开启访问。'
  })

Object.assign(MOBILE_CONTROL_MESSAGES.en, {
   advanced: 'Advanced',






})

Object.assign(MOBILE_CONTROL_MESSAGES.it, {
   advanced: 'Avanzato',






})

Object.assign(MOBILE_CONTROL_MESSAGES.zh, {
   advanced: '高级',






})

Object.assign(MOBILE_CONTROL_MESSAGES.en, {
  requestTimeout: 'The operation timed out. Confirm that DSH is still running, then try again.',
  invalidResponse: 'The server replied with a body that is not valid JSON. Confirm the plugin and DSH versions match, then reload the page.',
  diagnostics: 'Diagnostics', openDiagnostics: 'Open connection diagnostics', back: 'Back', backToMobile: 'Back to Mobile access', connectionDiagnostics: 'Connection diagnostics',
  diagnosticsIntro: 'Check versions, gateway, network adapter, firewall, and remote channel. The report is automatically redacted and never reads conversations or credentials.',
  diagnosticsNotRun: 'Not checked yet', diagnosticsStartHint: 'Select the button below to begin.', diagnosticsIdleMeta: 'Waiting to run · connection status only', diagnosticsStart: 'Start check', diagnosticsCopy: 'Copy redacted report', diagnosticsAdvanced: 'Advanced diagnostic details',
  diagnosticsComplete: 'Check complete', diagnosticsAttention: 'Some items need attention', diagnosticsProblem: 'Connection problems found',
  diagnosticStatusOk: 'OK', diagnosticStatusWarning: 'Attention', diagnosticStatusError: 'Problem', diagnosticStatusInfo: 'Info', diagnosticItems: '{count} items', diagnosticCheck: 'Check', diagnosticAction: 'Suggested action',
  diagnosticNeedsAction: 'Needs action', diagnosticDetails: 'Check details', diagnosticOther: 'Other checks', diagnosticNoBlockers: '{count} checks · no blocking issues found', diagnosticNeedsCount: '{count} checks · {issues} need attention',
  diagnosticsChecking: 'Checking…', diagnosticsCheckingTitle: 'Checking connection', diagnosticsCheckingText: 'This usually takes a few seconds. The remote channel performs a real reachability test.', diagnosticsRunningMeta: 'Running · keep DSH online',
  diagnosticsIncomplete: 'Check not completed', diagnosticsReadFailed: 'Could not read diagnostics: {error}', diagnosticsUnavailable: 'Diagnostics service unavailable · try again later', diagnosticsRetry: 'Check again', diagnosticsCopied: 'Redacted report copied. You can paste it directly into an issue.', diagnosticsCopyManual: 'Clipboard access was denied. Details are expanded for manual copying.',
  diagnosticLabelVersions: 'Version compatibility', diagnosticLabelNetwork: 'Local network adapter', diagnosticLabelLan: 'Local network gateway', diagnosticLabelFirewall: 'Windows Firewall',  diagnosticLabelPhone: 'Phone network',

})
Object.assign(MOBILE_CONTROL_MESSAGES.it, {
  requestTimeout: 'Operazione scaduta. Verifica che DSH sia ancora in esecuzione e riprova.',
  invalidResponse: 'Il server ha restituito un contenuto che non è JSON valido. Verifica che le versioni del plugin e di DSH corrispondano, poi ricarica la pagina.',
  diagnostics: 'Diagnostica', openDiagnostics: 'Apri diagnostica connessione', back: 'Indietro', backToMobile: 'Torna ad Accesso mobile', connectionDiagnostics: 'Diagnostica connessione',
  diagnosticsIntro: 'Controlla versioni, gateway, scheda di rete, firewall e canale remoto. Il report viene anonimizzato automaticamente e non legge conversazioni o credenziali.',
  diagnosticsNotRun: 'Controllo non eseguito', diagnosticsStartHint: 'Premi il pulsante sotto per iniziare.', diagnosticsIdleMeta: 'In attesa · solo stato connessione', diagnosticsStart: 'Avvia controllo', diagnosticsCopy: 'Copia report anonimizzato', diagnosticsAdvanced: 'Dettagli diagnostici avanzati',
  diagnosticsComplete: 'Controllo completato', diagnosticsAttention: 'Alcuni elementi richiedono attenzione', diagnosticsProblem: 'Rilevati problemi di connessione',
  diagnosticStatusOk: 'OK', diagnosticStatusWarning: 'Attenzione', diagnosticStatusError: 'Problema', diagnosticStatusInfo: 'Informazione', diagnosticItems: '{count} elementi', diagnosticCheck: 'Controllo', diagnosticAction: 'Suggerimento',
  diagnosticNeedsAction: 'Da risolvere', diagnosticDetails: 'Dettagli controllo', diagnosticOther: 'Altri controlli', diagnosticNoBlockers: '{count} controlli · nessun problema bloccante', diagnosticNeedsCount: '{count} controlli · {issues} richiedono attenzione',
  diagnosticsChecking: 'Controllo…', diagnosticsCheckingTitle: 'Controllo connessione', diagnosticsCheckingText: 'Di solito richiede pochi secondi. Il canale remoto esegue un test reale di raggiungibilità.', diagnosticsRunningMeta: 'In esecuzione · mantieni DSH online',
  diagnosticsIncomplete: 'Controllo non completato', diagnosticsReadFailed: 'Impossibile leggere la diagnostica: {error}', diagnosticsUnavailable: 'Servizio diagnostico non disponibile · riprova più tardi', diagnosticsRetry: 'Ripeti controllo', diagnosticsCopied: 'Report anonimizzato copiato. Puoi incollarlo direttamente in una issue.', diagnosticsCopyManual: 'Il browser ha negato la copia. I dettagli sono stati aperti per la copia manuale.',
  diagnosticLabelVersions: 'Compatibilità versioni', diagnosticLabelNetwork: 'Scheda rete locale', diagnosticLabelLan: 'Gateway rete locale', diagnosticLabelFirewall: 'Windows Firewall',  diagnosticLabelPhone: 'Rete telefono',

})
Object.assign(MOBILE_CONTROL_MESSAGES.zh, {
  requestTimeout: '操作超时，请确认 DSH 仍在运行后重试。',
  invalidResponse: '服务端返回的内容不是有效的 JSON，请确认插件与 DSH 版本匹配后刷新页面。',
  diagnostics: '诊断', openDiagnostics: '打开连接诊断', back: '返回', backToMobile: '返回移动访问', connectionDiagnostics: '连接诊断',
  diagnosticsIntro: '检查版本、网关、网卡、防火墙和远程通道。报告自动脱敏，不读取对话或凭据。', diagnosticsNotRun: '尚未检查', diagnosticsStartHint: '点击下方按钮开始。', diagnosticsIdleMeta: '等待运行 · 仅收集连接状态', diagnosticsStart: '开始检查', diagnosticsCopy: '复制脱敏报告', diagnosticsAdvanced: '高级诊断详情',
  diagnosticsComplete: '检查完成', diagnosticsAttention: '有项目需要留意', diagnosticsProblem: '发现连接问题',  diagnosticStatusOk: '正常', diagnosticStatusWarning: '注意', diagnosticStatusError: '问题', diagnosticStatusInfo: '说明', diagnosticItems: '{count} 项', diagnosticCheck: '检查项', diagnosticAction: '建议', diagnosticNeedsAction: '需要处理', diagnosticDetails: '检查详情', diagnosticOther: '其他检查', diagnosticNoBlockers: '{count} 项检查 · 未发现阻断问题', diagnosticNeedsCount: '{count} 项检查 · {issues} 项需要处理',
  diagnosticsChecking: '正在检查…', diagnosticsCheckingTitle: '正在检查连接', diagnosticsCheckingText: '通常几秒内完成。远程通道会执行一次真实可达性测试。', diagnosticsRunningMeta: '正在运行 · 请保持 DSH 在线', diagnosticsIncomplete: '检查未完成', diagnosticsReadFailed: '无法读取诊断结果：{error}', diagnosticsUnavailable: '诊断服务暂不可用 · 请稍后重试', diagnosticsRetry: '重新检查', diagnosticsCopied: '脱敏报告已复制，可直接粘贴到 Issue。', diagnosticsCopyManual: '浏览器未允许复制，已展开详情，请手动复制。',
  diagnosticLabelVersions: '版本兼容', diagnosticLabelNetwork: '局域网网卡', diagnosticLabelLan: '局域网网关', diagnosticLabelFirewall: 'Windows 防火墙',  diagnosticLabelPhone: '手机网络'
  })

/** Copy for the copied diagnostic report header. */
export const LOCALIZED_DIAGNOSTIC_COPY = {
  "en": {
    "reportTitle": "Mauwork diagnostic report",
    "generated": "Generated"
  },
  "it": {
    "reportTitle": "Report diagnostico Mauwork",
    "generated": "Generato"
  },
  "zh": {
    "reportTitle": "Mauwork 诊断报告",
    "generated": "生成时间"
  }
} as const

/** Measurement boundaries shared by diagnostic cards and copied reports. */
export const DIAGNOSTIC_SCOPE_MESSAGES = {
  "en": {
    "scripts": "Page scripts",
    "configuration": "Configuration",
    "computer": "Computer-side check",
    "phone": "Phone not tested",
    "versions": "Version information",
    "coverage": "Computer-side checks only. Phone reachability, authenticated pages, resources and WebSockets have not been verified."
  },
  "it": {
    "scripts": "Script pagina",
    "configuration": "Configurazione",
    "computer": "Controllo dal computer",
    "phone": "Telefono non verificato",
    "versions": "Informazioni versioni",
    "coverage": "Solo controlli dal computer. Raggiungibilità dal telefono, pagine autenticate, risorse e WebSocket non verificati."
  },
  "zh": {
    "scripts": "页面脚本",
    "configuration": "配置信息",
    "computer": "电脑侧检查",
    "phone": "手机尚未验证",
    "versions": "版本信息",
    "coverage": "仅为电脑侧检查。手机可达性、认证页面、资源加载和 WebSocket 尚未验证。"
  }
} as const

/** Localized detail/action for every diagnostic reason the computer can emit. */
export const DIAGNOSTIC_REASON_MESSAGES = {
  "en": {
    "lan-setup-required": [
      "Local network setup has not been completed.",
      "Return to Local network and choose a network to finish setup."
    ],
    "versions-current": [
      "Installed plugin, DSH, and minimum Android app versions are shown.",
      ""
    ],
    "network-unavailable": [
      "The saved local network adapter is unavailable.",
      "Run dsh-mobile setup again."
    ],
    "network-interface": [
      "Using network interface {interfaceName}.",
      ""
    ],
    "lan-ready": [
      "The computer gateway is listening at {endpointSuffix}; phone reachability is unverified.",
      ""
    ],
    "lan-off": [
      "Local network access is currently off.",
      "Enable local network access when the phone must connect directly."
    ],
    "firewall-ready": [
      "Enabled local TCP/discovery rules were found; this does not prove the phone route is permitted.",
      ""
    ],
    "firewall-missing": [
      "The complete local network firewall rules were not found.",
      "Run dsh-mobile setup as administrator and check the firewall rules."
    ],
    "firewall-unknown": [
      "The system did not allow the plugin to read firewall status.",
      "If the phone cannot find this computer, run setup as administrator."
    ],
    "firewall-inactive": [
      "LAN is off, so LAN firewall rules were not probed. This does not assess the remote entry.",
      "Enable LAN first if you need a local connection."
    ],
    "plugin-inspection-unavailable": [
      "Active page scripts could not be inspected; absence of a competing remote channel is unverified.",
      "Other network checks are independent. Keep the reproduction environment and inspect the relevant plugins."
    ],
    "competing-remote-channel": [
      "Another remote plugin is injecting its own request channel; the phone may show that plugin’s pairing screen.",
      "Turn off dsh-remote-web-ui remote access on the computer, refresh, and pair using the current Mauwork QR code. Do not mix pairing codes."
    ],
    "phone-network-unknown": [
      "The phone network, paired page, resources and WebSocket have not been tested by this computer.",
      "Test from the current phone network; record the failing stage without sharing pairing secrets."
    ]
  },
  "it": {
    "lan-setup-required": [
      "La configurazione della rete locale non è completa.",
      "Torna a Rete locale e scegli una rete per completare la configurazione."
    ],
    "versions-current": [
      "Sono indicate le versioni installate di plugin e DSH e la versione minima dell’app Android.",
      ""
    ],
    "network-unavailable": [
      "La scheda di rete locale salvata non è disponibile.",
      "Esegui di nuovo dsh-mobile setup."
    ],
    "network-interface": [
      "È in uso l’interfaccia di rete {interfaceName}.",
      ""
    ],
    "lan-ready": [
      "Il gateway del computer è in ascolto su {endpointSuffix}; il telefono non è verificato.",
      ""
    ],
    "lan-off": [
      "L’accesso dalla rete locale è disattivato.",
      "Attiva l’accesso locale quando il telefono deve collegarsi direttamente."
    ],
    "firewall-ready": [
      "Trovate regole TCP/discovery abilitate; il percorso dal telefono non è verificato.",
      ""
    ],
    "firewall-missing": [
      "Le regole firewall complete per la rete locale non sono state trovate.",
      "Esegui dsh-mobile setup come amministratore e controlla le regole firewall."
    ],
    "firewall-unknown": [
      "Il sistema non ha consentito al plugin di leggere lo stato del firewall.",
      "Se il telefono non trova il computer, esegui setup come amministratore."
    ],
    "firewall-inactive": [
      "LAN disattivata: regole firewall locali non verificate. Il canale remoto non viene valutato da questo controllo.",
      "Abilita LAN prima di verificare una connessione locale."
    ],
    "plugin-inspection-unavailable": [
      "Script attivi non verificati; non è confermata l’assenza di un altro canale remoto.",
      "Gli altri controlli sono indipendenti. Mantieni il caso riproducibile e controlla i plugin coinvolti."
    ],
    "competing-remote-channel": [
      "Un altro plugin remoto sta inserendo il proprio canale di richieste; sul telefono potrebbe apparire la sua schermata di abbinamento.",
      "Disattiva l’accesso remoto di dsh-remote-web-ui sul computer, aggiorna la pagina e usa il codice QR corrente di Mauwork. Non mescolare i codici."
    ],
    "phone-network-unknown": [
      "Rete del telefono, pagina abbinata, risorse e WebSocket non sono stati verificati dal computer.",
      "Verifica dalla rete del telefono e indica la fase del problema senza condividere credenziali."
    ]
  },
  "zh": {
    "lan-setup-required": [
      "尚未完成局域网初始化。",
      "返回局域网页选择网卡并完成配置。"
    ],
    "versions-current": [
      "已显示插件、DSH 和 Android App 最低版本。",
      ""
    ],
    "network-unavailable": [
      "已保存的局域网网卡当前不可用。",
      "重新运行 dsh-mobile setup。"
    ],
    "network-interface": [
      "正在使用网卡 {interfaceName}。",
      ""
    ],
    "lan-ready": [
      "电脑网关已监听 {endpointSuffix}；手机能否到达尚未验证。",
      ""
    ],
    "lan-off": [
      "局域网访问当前未开启。",
      "手机需要直连时开启局域网访问。"
    ],
    "firewall-ready": [
      "已发现启用的局域网 TCP 与发现规则；这不证明手机路由或全部防火墙策略已放行。",
      ""
    ],
    "firewall-missing": [
      "未找到完整的局域网防火墙规则。",
      "以管理员身份运行 dsh-mobile setup 并检查防火墙规则。"
    ],
    "firewall-unknown": [
      "系统未允许插件读取防火墙状态。",
      "若手机找不到电脑，请以管理员身份运行 setup。"
    ],
    "firewall-inactive": [
      "局域网未启用，本次没有探测局域网防火墙规则，不用于判断远程入口。",
      "需要局域网连接时，先启用再检查。"
    ],
    "plugin-inspection-unavailable": [
      "本次未能检查活动页面脚本，不能据此认定不存在其他远程通道。",
      "其余网络项目独立检查；保留复现环境并核对相关插件。"
    ],
    "competing-remote-channel": [
      "检测到另一个远程插件注入自己的请求通道；手机可能显示它的配对页面。",
      "在电脑端关闭 dsh-remote-web-ui 的远程访问并刷新，再用 Mauwork 当前二维码配对；不要混用配对码。"
    ],
    "phone-network-unknown": [
      "电脑没有验证手机网络、配对后的页面、资源和 WebSocket。",
      "请用手机当前网络实际连接，记录失败阶段，不要提供配对密钥。"
    ]
  }
} as const

// ── 接入既有 frps（attach）与自签穿透档：三语必须同时补齐（N12 断言键集一致） ──
Object.assign(MOBILE_CONTROL_MESSAGES.en, {
  pairingAdvanced: 'Other pairing methods (QR code and link)',
  pairingAdvancedHint: 'Sign in to the same account on the phone and connect from My computers. The QR code and pairing link are fallbacks for signed-out or temporary phones.',
  phoneLinkEntry: 'Phone', openPhoneLink: 'Open phone connection', phoneLinkTitle: 'Phone connection',
  directoryIntro: 'Register this computer with your Mauwork account so phones signed in to the same account can connect. Pairing requests appear here for approval.',
  directoryRequireApproval: 'New phones wait here until you allow them.',
  directoryPhaseDisabled: 'The account directory is off on this computer.',
  directoryPhaseWaitingAccount: 'Waiting for you to sign in to the account.',
  directoryPhaseWaitingGateway: 'Waiting for the local listener. Turn on Mobile access, or check the selected network.',
  directoryPhaseRegistering: 'Registering this computer…',
  directoryPhaseRelayConnecting: 'Connecting the relay…',
  directoryPhaseOnline: 'Ready — a phone on this account can connect.',
  directoryPhaseBackoff: 'Temporarily offline; retrying at {time}.',
  directoryPhaseRemoved: 'This computer was removed from the account.',
  directoryPhaseBlocked: 'The account blocked this computer.',
  directoryPhaseUnknown: 'Status is unavailable right now.',
  directoryReason: 'Reason: {reason}',
  directoryDeviceName: 'Computer name', directorySubdomain: 'Subdomain', directoryPublicUrl: 'Public address',
  directoryRelay: 'Relay', directoryRelayConnected: 'Connected', directoryRelayDisconnected: 'Not connected',
  directoryOrigins: 'Reported addresses', directoryFingerprint: 'Certificate fingerprint', directoryLastHeartbeat: 'Last heartbeat',
  directoryRefresh: 'Refresh',
  directoryRenameTitle: 'Rename this computer', directoryRenamePlaceholder: 'New computer name', directoryRenameAction: 'Save name',
  directoryRenameDone: 'Name updated.', directoryRenameInvalid: 'Use 1–64 characters without control characters.',
  directoryApprovalsTitle: 'Pairing requests', directoryApprovalsEmpty: 'No phone is waiting to connect.',
  directoryApprovalMeta: 'Requested {created} · expires {expires}',
  directoryAllow: 'Allow', directoryDeny: 'Deny',
  directoryAllowed: 'Phone allowed.', directoryDenied: 'Request denied.',
  directoryApprovalFailed: 'The phone could not be paired. Ask it to try again.',
  directoryApprovalGone: 'This request is no longer pending.',
  directoryReAdd: 'Add back to account', directoryReAddConfirm: 'Register this computer with the account again?',
  directoryReAdded: 'This computer was added back to the account.',
  directoryLeave: 'Remove from account',
  directoryLeaveConfirm: 'Remove this computer from the account? Phones will no longer find it until you add it back.',
  directoryLeft: 'This computer was removed from the account.',
  directoryUnavailable: 'The account directory is unavailable.'
  })

Object.assign(MOBILE_CONTROL_MESSAGES.zh, {
  phoneLinkEntry: '手机', openPhoneLink: '打开手机连接', phoneLinkTitle: '手机连接',
  directoryIntro: '把这台电脑登记到 Mauwork 账号：登录同一账号的手机即可连接，配对请求会在这里等你确认。',
  directoryRequireApproval: '新手机连接前需要在这里允许。',
  directoryPhaseDisabled: '本机未启用账号目录。',
  directoryPhaseWaitingAccount: '等待登录账号。',
  directoryPhaseWaitingGateway: '局域网监听未启动，正在等待。请打开「移动访问」开关，或检查所选网络。',
  directoryPhaseRegistering: '正在登记这台电脑…',
  directoryPhaseRelayConnecting: '正在连接中继…',
  directoryPhaseOnline: '已就绪，同账号手机可以连接。',
  directoryPhaseBackoff: '暂时离线，将在 {time} 重试。',
  directoryPhaseRemoved: '这台电脑已被移出账号。',
  directoryPhaseBlocked: '账号已封禁这台电脑。',
  directoryPhaseUnknown: '暂时无法获取状态。',
  directoryReason: '原因：{reason}',
  directoryDeviceName: '电脑名称', directorySubdomain: '子域名', directoryPublicUrl: '公网地址',
  directoryRelay: '中继', directoryRelayConnected: '已连接', directoryRelayDisconnected: '未连接',
  directoryOrigins: '上报地址', directoryFingerprint: '证书指纹', directoryLastHeartbeat: '上次心跳',
  directoryRefresh: '刷新',
  directoryRenameTitle: '修改电脑名称', directoryRenamePlaceholder: '新的电脑名称', directoryRenameAction: '保存名称',
  directoryRenameDone: '名称已更新。', directoryRenameInvalid: '名称需为 1–64 个字符，且不能包含控制字符。',
  directoryApprovalsTitle: '配对请求', directoryApprovalsEmpty: '暂无等待连接的手机。',
  directoryApprovalMeta: '请求于 {created} · {expires} 过期',
  directoryAllow: '允许', directoryDeny: '拒绝',
  directoryAllowed: '已允许该手机连接。', directoryDenied: '已拒绝该请求。',
  directoryApprovalFailed: '手机配对失败，请让手机重试。',
  directoryApprovalGone: '该请求已失效。',
  directoryReAdd: '重新加入账号', directoryReAddConfirm: '要重新把这台电脑加入账号吗？',
  directoryReAdded: '已重新加入账号。',
  directoryLeave: '移出账号',
  directoryLeaveConfirm: '要把这台电脑移出账号吗？移出后手机将无法连接，直到重新加入。',
  directoryLeft: '已把这台电脑移出账号。',
  directoryUnavailable: '账号目录当前不可用。'
  })

Object.assign(MOBILE_CONTROL_MESSAGES.it, {
  pairingAdvanced: 'Altri metodi di abbinamento (codice QR e link)',
  pairingAdvancedHint: 'Accedi allo stesso account sul telefono e collegati da I miei computer. Codice QR e link di abbinamento sono alternative per telefoni non connessi o temporanei.',
  phoneLinkEntry: 'Telefono', openPhoneLink: 'Apri collegamento telefono', phoneLinkTitle: 'Collegamento telefono',
  directoryIntro: 'Registra questo computer con il tuo account Mauwork: i telefoni con lo stesso account possono collegarsi e le richieste di abbinamento compaiono qui.',
  directoryRequireApproval: 'I nuovi telefoni attendono qui la tua approvazione.',
  directoryPhaseDisabled: 'La directory account è disattivata su questo computer.',
  directoryPhaseWaitingAccount: 'In attesa dell’accesso all’account.',
  directoryPhaseWaitingGateway: 'In attesa del listener locale. Attiva Accesso mobile o controlla la rete selezionata.',
  directoryPhaseRegistering: 'Registrazione del computer…',
  directoryPhaseRelayConnecting: 'Connessione del relay…',
  directoryPhaseOnline: 'Pronto: un telefono con questo account può connettersi.',
  directoryPhaseBackoff: 'Temporaneamente offline; nuovo tentativo alle {time}.',
  directoryPhaseRemoved: 'Questo computer è stato rimosso dall’account.',
  directoryPhaseBlocked: 'L’account ha bloccato questo computer.',
  directoryPhaseUnknown: 'Stato non disponibile al momento.',
  directoryReason: 'Motivo: {reason}',
  directoryDeviceName: 'Nome computer', directorySubdomain: 'Sottodominio', directoryPublicUrl: 'Indirizzo pubblico',
  directoryRelay: 'Relay', directoryRelayConnected: 'Connesso', directoryRelayDisconnected: 'Non connesso',
  directoryOrigins: 'Indirizzi segnalati', directoryFingerprint: 'Impronta certificato', directoryLastHeartbeat: 'Ultimo heartbeat',
  directoryRefresh: 'Aggiorna',
  directoryRenameTitle: 'Rinomina questo computer', directoryRenamePlaceholder: 'Nuovo nome computer', directoryRenameAction: 'Salva nome',
  directoryRenameDone: 'Nome aggiornato.', directoryRenameInvalid: 'Usa da 1 a 64 caratteri senza caratteri di controllo.',
  directoryApprovalsTitle: 'Richieste di abbinamento', directoryApprovalsEmpty: 'Nessun telefono in attesa.',
  directoryApprovalMeta: 'Richiesta {created} · scade {expires}',
  directoryAllow: 'Consenti', directoryDeny: 'Rifiuta',
  directoryAllowed: 'Telefono autorizzato.', directoryDenied: 'Richiesta rifiutata.',
  directoryApprovalFailed: 'Impossibile abbinare il telefono. Chiedi di riprovare.',
  directoryApprovalGone: 'La richiesta non è più in attesa.',
  directoryReAdd: 'Aggiungi di nuovo all’account', directoryReAddConfirm: 'Registrare di nuovo questo computer nell’account?',
  directoryReAdded: 'Computer aggiunto di nuovo all’account.',
  directoryLeave: 'Rimuovi dall’account',
  directoryLeaveConfirm: 'Rimuovere questo computer dall’account? I telefoni non lo troveranno più finché non lo aggiungi di nuovo.',
  directoryLeft: 'Computer rimosso dall’account.',
  directoryUnavailable: 'La directory account non è disponibile.'
  })
