import { ConfigJsonPreview, type ConfigFileState } from "$lib/components/explorer/ConfigForm";

// 配置文件: the settings file taking shape as the form is filled in.
//
// WHY A SECOND SETTINGS PAGE
//   设置 answers "what does this option do" -- labels, help, defaults. This one
//   answers "what is actually in my file": the JSON the save will PUT, rendered
//   from the same draft, so it cannot drift from what gets written. That is the
//   question the JSONC file itself answers and the form only implies, and it is
//   the arrangement openclaw's own config editor uses -- the file on one side,
//   the form on the other.
//
// READ-ONLY ON THE LEFT, BY DESIGN
//   Editing the text would mean a second write path: parsing free text into a
//   draft, merging it with the file, and keeping the two panes in agreement when
//   only one of them was touched. The server edits one key at a time precisely
//   so comments and unknown keys survive; typing into a text box that pretends
//   to be the file would put that at risk for a box nobody needs. If the text
//   view is not enough, the file is an ordinary file -- any editor can have it.
//
// The preview is above the form only on a narrow screen: with two columns the
// reading order is preview-then-form, and stacked the same order would push the
// form below a long block of JSON.
// The two routes now share a single mounted form. The read-only pane receives
// its draft from that form, including on narrow screens where only one pane fits.
export function ConfigFileView({ draft }: Pick<ConfigFileState, "draft">) {
  // Same rule as 设置: a file with a syntax error is a document we do not fully
  // understand, and writing over it would be a guess.
  return (
    <div className="settings-preview-pane">
      <ConfigJsonPreview draft={draft} className="h-full" />
    </div>
  );
}
