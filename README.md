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

認証ページは通常 `identify` スコープでDiscordへ移動します。認証設定で荒らしサーバー参加チェックがONの場合だけ `identify guilds` を使い、指定チャンネルに登録されたサーバーIDへの参加確認を行います。戻ってきた認証コードと開始時に生成した照合情報をGuard APIの `/verify/oauth/complete` に送ります。Client SecretはGitHub Pagesやソースコードに置かず、Guard APIの実行環境に `DISCAT_GUARD_DISCORD_CLIENT_SECRET` として設定してください。照合に使う秘密値も `DISCAT_GUARD_VERIFICATION_SECRET` に設定します。

認証ボタンを2秒押し続けるとDiscord認証へ進みます（キーボードではEnterまたはSpaceを2秒押し続けます）。途中で離すと中止されます。PC（幅861px以上）ではサーバー情報と認証操作を左右に並べ、スマホでは認証ボタンを画面下に固定します。

Discord側の反映がすぐ完了しない場合、ページはGuard APIが返したoperation IDを同一Originの `/verify/operations/{operation_id}` で確認し、完了または失敗が確定するまで最大55秒待機します。認証コードや認証リンクの値を再送する方式ではありません。

指定サーバーへの参加を検知した場合、管理者向けの認証ログに一致したサーバーのIDと認証時点の名前を表示します。一致していないサーバーの名前はこの用途では保存せず、名前を取得できない場合や古い記録では「名前不明」と表示します。

## ブラウザー情報の照合

ページはブラウザーごとに暗号学的にランダムなブラウザー・インスタンスIDを生成し、同一Originの `localStorage` に保存します。Guard APIは受信したIDを秘密鍵で直ちにHMAC化し、元のIDは保存せずHMAC値だけを保存して、同じブラウザー・プロファイルからの複数アカウントを一致として検出します。ブラウザーを共有する別の人も一致するため、同一人物の証明にはなりません。保存情報を消した場合や別ブラウザーを使った場合は、この一致を検出できません。

接続元IPは別のHMAC化された補助シグナルとして照合します。WebGL・Canvas・画面・OS・CPU等の端末プロファイルとIPが一致した場合は低確信度の候補を強めますが、共有IP単独の一致はネットワーク候補として記録するだけです。IPまたは端末プロファイルだけで荒らし登録への自動関連付け、キック、BANは行いません。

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
