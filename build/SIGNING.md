# PACA — Assinatura de Código (Code Signing)

Este documento explica como assinar o instalador do PACA para que ele
passe no **Smart App Control**, **Windows Defender SmartScreen** e
**Antivírus** sem que o usuário precise desligar nada ou clicar em "executar mesmo assim".

---

## 1. Por que assinar?

Sem assinatura de código com uma **CA confiável**:
- Windows 10/11 com **Smart App Control** em modo *Enforce* **bloqueia direto**.
- **SmartScreen** marca como "aplicativo não reconhecido".
- **Defender** pode **quarentenar** apps novos não assinados (falsos positivos).

No **Windows Server** normalmente **não há o SAC ativo**, mas o **SmartScreen**
(Mark of the Web) e o **Defender** ainda aparecem se o arquivo for baixado da
internet ou for pouco conhecido.

Assinando, tudo isso deixa de ser um problema.

---

## 2. Escolher o certificado (OV vs EV)

| | OV (Organization Validation) | EV (Extended Validation) |
|---|---|---|
| Detecção de edição | Comprador/produto é assinado | Mesmo, mas reputação sobe mais rápido |
| Preço | ~R$ 700–1.500/ano | ~R$ 1.500–3.000/ano |
| Exige empresa (CNPJ) | Sim | Sim (verificação mais rígida) |
| Entrega | Dias (validação de empresa) | Dias–semanas |
| Recomendação | **Bom ponto de partida** | Melhor para distribuição ampla |

Onde comprar (no BR / internacionais confiáveis):
- **Certisign** (BR)
- **Symantec / DigiCert** (internacional, é o mais conhecido)
- **Sectigo** (bom custo-benefício)
- **SSL.com**, **GoGetSSL** (revendedores)

Normalmente você compra o "Code Signing (OV)" e recebe um link de emissão;
faz-se a validação da empresa (CNPJ/D&amp;B ou carta), e então lança o
certificado no Windows de onde fará a assinatura.

---

## 3. Instalar o signtool (Windows SDK)

O `signtool.exe` vem junto do **Windows SDK**. Instalação:

1. Baixe o **Windows SDK**: https://developer.microsoft.com/windows/downloads/windows-sdk/
2. Rode o instalador e marque pelo menos a opção
   **"Windows SDK for Desktop Apps"**.
3. Confira que foi instalado:
   ```
   C:\Program Files (x86)\Windows Kits\10\bin\10.0.<versão>\x64\signtool.exe
   ```

---

## 4. Assinar o instalador

### 4.1 Se você tem o certificado em um **arquivo .pfx** (mais comum para OV):

```bat
build\sign-installer.cmd "C:\certs\paca.pfx" "SUA_SENHA" "C:\IA\PACA\build-installer\out"
```

O script (já pronto em `build\sign-installer.cmd`):
1. Localiza o `signtool`.
2. Assina `PACA-Setup.exe` com **SHA-256** e carimbo de tempo (**DigiCert**).
3. Verifica a assinatura.

> ⚠️ Guarde a senha do .pfx em segredo (ex.: cofre de senhas).
> Nunca commite a senha no repositório.

### 4.2 Se o certificado está **instalado no Windows** (sem pfx exportável):

Assine por **thumbprint** do certificado, já no repositório (Store):

```bat
signtool sign /fd SHA256 /sha1 <THUMBPRINT> /tr http://timestamp.digicert.com /td SHA256 "PACA-Setup.exe"
```

Para achar o thumbprint:
```
certmgr.msc → Certificados Pessoais → (seu cert) → duplo clique → Detalhes → Impressão digital (thumbprint)
```

### 4.3 Certificado em **smartcard/HSM**:

Use o ícone **"Mais ações"** do signtool ou o **Azure Trusted Signing** /
**KeyVault** — não há senha/sem exportação de chave nessas modalidades.

---

## 5. Verificar

```bat
signtool verify /pa /v "C:\IA\PACA\build-installer\out\PACA-Setup.exe"
```

Deve mostrar **"Sucesso", "SHA1 ok", "Cert chain ok", "Trusted by CA"**,
e a marca de tempo válida.

---

## 6. Distribuição final

Depois de assinado, redistribua `PACA-Setup.exe`. Se quiser que o instalador
tenha **reputação** (SmartScreen "mais confiável") mais rápido, você pode
enviar o arquivo para revisão na Microsoft (formulário de submissão do
Defender) após algumas distribuições, mas isso é opcional.

---

## 7. Observações de segurança (conforme a arquitetura PACA)

- A assinatura é **somente confiança/distribuição** — não muda o fato de que
  o PACA **nunca executa ações remotamente** (Princípio 1 da especificação).
- O **certificado de assinatura não é** a chave de licenciamento; são coisas
  diferentes. Recomenda-se guardar o .pfx em máquina separada/dedicada.