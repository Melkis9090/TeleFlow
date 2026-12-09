<div align="center">

# TeleFlow

**Baixe mídias do Telegram Web individualmente ou em lote.**

[![Licença GPL-3.0](https://img.shields.io/badge/licen%C3%A7a-GPL--3.0-blue)](./LICENSE)

</div>

## O que é o TeleFlow?

TeleFlow é uma extensão de navegador para o Telegram Web. Ela adiciona controles para baixar fotos, GIFs, vídeos e mensagens de voz, além de um painel para localizar e baixar várias mídias e documentos de uma conversa.

O projeto combina o script de download original [Telegram Media Downloader](https://github.com/Neet-Nestor/Telegram-Media-Downloader), usado com os créditos de seus autores, com uma extensão Manifest V3 e um baixador em lote.

## Como o sistema funciona

- **Extensão Manifest V3:** o `manifest.json` registra os scripts e os sites do Telegram Web onde podem ser executados. Não há servidor próprio: a extensão funciona no navegador, dentro da aba do Telegram.
- **Integração com a página:** `extension_shim.js` e `tel_download.js` identificam mídias exibidas pelo Telegram e acrescentam botões de download ao visualizador. O painel de tarefas mostra progresso, permite cancelar e tentar novamente.
- **Downloads em lote:** `batch_download.js` percorre as mensagens que o Telegram já renderizou na conversa aberta, identifica fotos, vídeos e documentos e permite selecionar o que baixar. A varredura rola a lista de mensagens para carregar mais conteúdo; não consulta APIs internas de histórico do Telegram.
- **Salvar e organizar:** o usuário escolhe uma pasta de destino. O TeleFlow organiza arquivos em subpastas por conversa, legenda e tipo de mídia. Registra localmente os itens concluídos para evitar baixá-los novamente; se o arquivo correspondente não estiver mais na pasta, ele pode voltar a ser baixado.
- **Abrir o painel:** `extension_action.js` recebe o clique no ícone da extensão e, por meio de `extension_panel_bridge.js`, alterna o painel em uma aba do Telegram compatível.

## Instalar como extensão (Chrome ou Edge)

Esta é a forma de usar o TeleFlow como extensão. A instalação local é feita carregando a pasta do projeto no navegador:

1. Baixe o projeto como ZIP e extraia-o, ou clone este repositório. Mantenha juntos `manifest.json`, `src/` e `icons/`.
2. Abra a página de extensões do navegador:
   - Chrome: `chrome://extensions`
   - Edge: `edge://extensions`
3. Ative **Modo do desenvolvedor**.
4. Clique em **Carregar sem compactação** (ou **Load unpacked**) e selecione a pasta extraída que contém `manifest.json`.
5. Abra ou atualize o Telegram Web em [web.telegram.org](https://web.telegram.org/).
6. Com o Telegram Web aberto, clique no ícone do TeleFlow na barra de ferramentas (ou no menu de extensões). Esse clique abre ou fecha o painel de mídias. Se quiser, fixe o ícone na barra para facilitar o acesso.
7. Para baixar várias mídias, abra a conversa desejada, clique no ícone do TeleFlow, mantenha a seção **Baixar** selecionada e clique em **Analisar**. Depois que os itens aparecerem na biblioteca, selecione os que deseja, escolha a pasta em **Salvar em** e clique no botão de download no rodapé do painel.

O TeleFlow também tem download individual: com a extensão instalada e ativa, abra uma foto, vídeo ou story no visualizador do Telegram e use o botão de download que aparece nos controles da mídia. Esse botão é separado do ícone da extensão; o ícone abre o painel em lote. Os controles são carregados automaticamente quando você abre/atualiza uma página compatível do Telegram Web.

Após atualizar os arquivos do projeto, volte à página de extensões, clique em **Recarregar** no cartão do TeleFlow e atualize a aba do Telegram. Se o ícone mostrar um aviso ou o painel não abrir, confirme que está numa página do Telegram Web compatível e atualize a aba.

> O painel de seleção de pasta usa a File System Access API; a disponibilidade pode variar por navegador. O acesso à pasta é solicitado pelo navegador quando você escolhe o destino.

## Usar como script de usuário

O script individual `src/tel_download.js` também pode ser instalado em um gerenciador de userscripts, como Tampermonkey ou Violentmonkey. Nesse modo, instale o script a partir do [Greasy Fork](https://greasyfork.org/scripts/446342-telegram-media-downloader) ou importe o arquivo no gerenciador. **O baixador em lote faz parte da extensão e não está incluído no uso standalone do userscript.**

## Compatibilidade e observações

- Compatível com `web.telegram.org`, `webk.telegram.org` e `webz.telegram.org`.
- `webk.telegram.org` e `web.telegram.org/k/` são recomendados, especialmente para mensagens de voz.
- O baixador em lote só encontra conteúdo carregado/renderizado ao percorrer a conversa aberta; o resultado depende do que o Telegram Web disponibiliza na página.
- Use somente para conteúdo que você tem direito de salvar. Respeite a privacidade, os direitos autorais e os termos aplicáveis do Telegram.

## Desenvolvimento

Requer Node.js. Para executar as verificações automatizadas:

```sh
npm test
npm run check
```

## Créditos e licença

- Funcionalidade original de download e interface multilíngue: [Neet-Nestor/Telegram-Media-Downloader](https://github.com/Neet-Nestor/Telegram-Media-Downloader).
- Empacotamento como extensão e baixador em lote: este projeto.
- Licença: GPL-3.0. Consulte [LICENSE](./LICENSE).
