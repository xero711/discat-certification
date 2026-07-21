# Discat Guard Certification

GitHub Pagesで配信するDiscat Guardの認証ページです。

## URL

```text
https://xero-x.me/discat-certification/?guild_id=...
```

本番Originでは接続先を常に `https://guard-api.xero-x.me` へ固定し、query stringやlocalStorageによる上書きを受け付けません。ローカル開発時の `apiBase` は、既定のGuard APIまたはloopback (`localhost` / `127.0.0.1` / `::1`) だけを指定できます。

## Discord OAuth2 Redirect

Discord Developer Portal の Discat Guard アプリケーションで、OAuth2 の Redirects に次を完全一致で追加してください。

```text
https://xero-x.me/discat-certification/
```

認証ページは通常 `identify` スコープでDiscordへ移動します。認証設定で荒らしサーバー参加チェックがONの場合だけ `identify guilds` を使い、指定チャンネルに登録されたサーバーIDへの参加確認を行います。戻ってきた `code` と `guild_id` はGuard APIの `/verify/oauth/complete` に送ります。Client Secret はGitHub Pagesには置かず、Guard API側の `config.py` だけで使います。

Discord側の反映がすぐ完了しない場合、ページはGuard APIが返したoperation IDを同一Originの `/verify/operations/{operation_id}` で確認し、完了または失敗が確定するまで最大55秒待機します。認証コードや認証リンクの値を再送する方式ではありません。

## 端末判定

ページはブラウザーごとに暗号学的にランダムなブラウザー・インスタンスIDを生成し、同一Originの `localStorage` に保存します。Guard APIは受信したIDを秘密鍵で直ちにHMAC化し、元のIDは保存せずHMAC値だけを保存して、同じブラウザー・プロファイルからの複数アカウントを確定一致として検出します。

保存領域が使えない場合は、共有IPやUser-Agentを代替の確定識別子にはしません。WebGL・Canvas・画面・OS・CPU等の複数信号から端末プロファイルを作り、別ブラウザーや保存領域消去の候補を低確信度で通知します。ブラウザー情報は偽装でき、同じ物理端末でもプロファイルやブラウザーが変わるため、プロファイル一致だけで自動キック・BANは行いません。

## Guard側設定

`config.py` の公開URLをこのページに向けます。

```python
VERIFICATION_PUBLIC_BASE_URL = "https://xero-x.me/discat-certification/"
VERIFICATION_API_PUBLIC_BASE_URL = "https://guard-api.xero-x.me"
VERIFICATION_OAUTH_REDIRECT_URL = "https://xero-x.me/discat-certification/"
VERIFICATION_RESTRICTED_GUILD_CHANNEL_ID = 1507845496868438177
VERIFICATION_RESTRICTED_GUILD_MESSAGE_LIMIT = 1000
```

Guard API側のCORS許可Originには `https://xero-x.me` を含めてください。
Cloudflare Tunnelなどで `https://guard-api.xero-x.me` を Guard API の `http://127.0.0.1:8788` へ向けてください。
