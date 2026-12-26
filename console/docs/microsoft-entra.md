# Microsoft Entra ID: connect a company's Microsoft accounts

How a company on **Microsoft Entra ID** (formerly Azure Active Directory) lets its people connect Outlook, Calendar, OneDrive and Office files to Hexactra (E39.14, #1638). For the person who administers Hexactra and the person who administers Entra; they can be two people. Everything on Hexactra's side is on one page.

**Status.** Built and tested against an in-process fake of Microsoft. Looking up a company by its domain was also checked against Microsoft's real servers. The certificate, the approval and a connected account **have not been tried on a real tenant yet**: run [the checks for a company](acceptance-connections.md#1a-a-company-on-microsoft-entra-id) before you rely on it.

## In short

- **One organization.** Only accounts of the company's own tenant can connect.
- **People sign in as themselves** (OAuth 2.0 with PKCE, delegated permissions), under the company's multi-factor and Conditional Access rules. Hexactra reaches only what each person can reach. It never asks for application (tenant-wide) permissions.
- **A certificate or a client secret** proves the app to Entra. The certificate is made in Hexactra and its private key never leaves the server.
- **One approval for everyone** by an Entra administrator, who needs no Hexactra account.

## What you need

| Who | Needs |
|---|---|
| Hexactra administrator | Access to **Administration → Setup → Google and Microsoft apps**, and a console served over https |
| Entra administrator | A role that may register an application and grant consent for the organization |

## Set it up

![The Microsoft card set up for one organization: the checklist, who may connect, a new certificate waiting to be uploaded, and the approval buttons](images/connections-microsoft-company-desktop-dark.png)

1. **Register the app.** In the Microsoft Entra admin center open **App registrations, New registration**. For **Supported account types** choose **Accounts in this organizational directory only**.
2. **Add the redirect address.** Platform **Web**, with the address copied from the Microsoft card (`<console base>/api/connections/callback/microsoft`).
3. **Add the permissions.** **API permissions, Microsoft Graph, Delegated** (never Application). Take the rows your people will use:

   | For | Permissions |
   |---|---|
   | Signing in (always) | `offline_access`, `openid`, `email`, `profile`, `User.Read` |
   | Mail: read, send, organize | `Mail.Read`, `Mail.Send`, `Mail.ReadWrite` |
   | Calendar: read, change | `Calendars.Read`, `Calendars.ReadWrite` |
   | OneDrive and Office files: read, change | `Files.Read`, `Files.ReadWrite` |
   | Contacts: read | `Contacts.Read` |

4. **Name the company.** On the Microsoft card paste the **application (client) ID**, choose **One organization**, type the company's domain or its directory (tenant) ID, and save. A domain is looked up at Microsoft and saved as its tenant ID.
5. **Give the app a credential**, one of:
   - **A certificate** (recommended). **Generate a certificate**, **Download certificate**, upload it in Entra under **Certificates & secrets, Certificates**, then **Start using it**. Hexactra asks Microsoft first and changes nothing if the certificate is not accepted yet.
   - **A client secret.** Create it in Entra under **Certificates & secrets** and paste its value on the card.
6. **Approve for the organization.** The button opens Microsoft's approval page for an Entra administrator. If that is somebody else, use **Copy the approval link** and send it.

   ![The administrator page after the approval: the app is approved for the organization, people can now connect their work accounts](images/connections-microsoft-approved-desktop-dark.png)

7. **Optional, limit who may connect.** In Entra, **Enterprise applications**, the app, **Properties**, **Assignment required**; then assign people or groups.
8. **Switch it on.** **Let users connect Microsoft**, save, and press **Test app setup**.

People then connect their own account in **Settings → Accounts and tools → Connect an account → Microsoft**.

## What people see when Entra says no

| Message | Why | What to do |
|---|---|---|
| Your organization requires an administrator to approve this app | Step 6 is not done | Send the approval link shown with the message; connect again afterwards |
| Your organization's sign-in rules (Conditional Access) blocked this | A managed device, an approved network or a second factor is required | Change the rule for the app in Entra, or connect from an allowed device |
| Your organization lets only assigned people use this app | **Assignment required** is on | Assign the person or their group (step 7) |
| That account belongs to another organization | The account is of another tenant | Sign in with the company account |

![The Accounts and tools page: the organization requires an administrator to approve the app, with the Copy the approval link button](images/connections-approval-needed-desktop-dark.png)

## Keep it running

- **The certificate is valid for one year.** Doctor (`connections.microsoft_app`) warns 30 days before it expires and fails once it has. To replace it, press **Replace the certificate** and repeat step 5: the old one works until the new one is accepted.
- **One credential at a time.** Starting to use a certificate deletes the client secret; saving a client secret deletes the certificate in use.
- **Changing the organization** blocks accounts of the previous one at their next use (`TENANT_NOT_ALLOWED`) and keeps their sign-ins, so correcting a mistyped tenant brings them back.
- **When somebody leaves**, disabling their account in Entra ends Microsoft's side; remove the connection in Hexactra too.

![The Microsoft card with the certificate in use: its expiry, its thumbprint and Replace the certificate](images/connections-microsoft-certificate-desktop-dark.png)

The same pages work on a phone:

<img width="300" alt="The Microsoft card on a phone" src="images/connections-microsoft-company-phone-dark.png"> <img width="300" alt="The approval message on a phone" src="images/connections-approval-needed-phone-dark.png">

## When something fails

| You see | Cause and fix |
|---|---|
| Microsoft knows no organization with this domain (`CONNECTION_TENANT_NOT_FOUND`) | Use a domain verified in Entra, or the tenant ID from the Entra overview page |
| Microsoft does not accept this certificate yet (`CONNECTION_CERTIFICATE_REFUSED`) | It is not uploaded, or not to this app; upload it, wait a minute, press **Start using it** again |
| `APP_CREDENTIALS_REFUSED` in **Test app setup** | The client ID is wrong, or the secret or certificate was removed or expired |
| Microsoft shows a redirect address error | The address in Entra is not exactly the one on the card |

More codes: [connections.md, Diagnostics](connections.md#diagnostics-e5010). Rotation: [the operations runbook](runbooks/operations.md).

## Not supported

- The national clouds: US Government (GCC High, DoD) and China
- Application (tenant-wide) permissions
- A certificate when more than one organization may connect
- Shared mailboxes, and a search across SharePoint sites
- Signing in to the Hexactra console itself with Entra

## Security

The tenant is read from the sign-in Microsoft returns, not from the address typed, and is checked again at each use. Threats and what is tested: [security-connections.md](security-connections.md). What each kind of account can do: [the capability matrix](connections.md#what-each-kind-of-account-can-do).
