// Source for public/vendor/editor.js (the Mailchimp email editor).
// Rebuild: npm i @tiptap/core @tiptap/pm @tiptap/starter-kit @tiptap/extension-table @tiptap/extension-text-style
//          @tiptap/extension-text-align @tiptap/extension-subscript @tiptap/extension-superscript @tiptap/extensions esbuild
//          npx esbuild entry.js --bundle --minify --format=iife --outfile=public/vendor/editor.js
import { Editor, Mark, Node, Extension, mergeAttributes } from '@tiptap/core';
import StarterKit from '@tiptap/starter-kit';
import { TableKit, TableCell, TableHeader, Table } from '@tiptap/extension-table';
import { TextStyle, Color, BackgroundColor, FontFamily, FontSize } from '@tiptap/extension-text-style';
import TextAlign from '@tiptap/extension-text-align';
import Subscript from '@tiptap/extension-subscript';
import Superscript from '@tiptap/extension-superscript';
import { Placeholder, CharacterCount } from '@tiptap/extensions';
import { EditorState, TextSelection } from '@tiptap/pm/state';

// Comment pinned to text
const Comment = Mark.create({
  name: 'comment', inclusive: false, excludes: '',
  addAttributes() { return { id: { default: null, parseHTML: el => el.getAttribute('data-c'), renderHTML: a => ({ 'data-c': a.id }) } }; },
  parseHTML() { return [{ tag: 'mark.cmt' }, { tag: 'mark[data-c]' }]; },
  renderHTML({ HTMLAttributes }) { return ['mark', mergeAttributes({ class: 'cmt' }, HTMLAttributes), 0]; },
});

// Paragraph indent and line spacing (inline styles so they survive copy into Mailchimp)
const BlockFormat = Extension.create({
  name: 'blockFormat',
  addGlobalAttributes() {
    return [{
      types: ['paragraph', 'heading'],
      attributes: {
        indent: {
          default: 0,
          parseHTML: el => { const m = parseInt(el.style.marginLeft) || 0; const q = (el.className.match(/ql-indent-(\d)/) || [])[1]; return q ? +q : Math.round(m / 36); },
          renderHTML: a => a.indent ? { style: `margin-left:${a.indent * 36}px` } : {},
        },
        lineHeight: {
          default: null,
          parseHTML: el => el.style.lineHeight || null,
          renderHTML: a => a.lineHeight ? { style: `line-height:${a.lineHeight}` } : {},
        },
      },
    }];
  },
  addCommands() {
    const step = d => ({ state, tr, dispatch }) => {
      let changed = false;
      state.doc.nodesBetween(state.selection.from, state.selection.to, (node, pos) => {
        if (node.type.name === 'paragraph' || node.type.name === 'heading') {
          const v = Math.max(0, Math.min(8, (node.attrs.indent || 0) + d));
          if (v !== node.attrs.indent) { tr.setNodeMarkup(pos, undefined, { ...node.attrs, indent: v }); changed = true; }
        }
      });
      if (changed && dispatch) dispatch(tr);
      return changed;
    };
    return {
      indent: () => step(1), outdent: () => step(-1),
      setLineHeight: v => ({ commands }) => { commands.updateAttributes('paragraph', { lineHeight: v }); commands.updateAttributes('heading', { lineHeight: v }); return true; },
    };
  },
});

// Image you can drag, resize and wrap text around
const ALIGN = {
  left: 'display:block;margin:6px auto 10px 0',
  center: 'display:block;margin:6px auto 10px',
  right: 'display:block;margin:6px 0 10px auto',
  wrapleft: 'float:left;margin:4px 18px 8px 0',
  wrapright: 'float:right;margin:4px 0 8px 18px',
};
const MailImage = Node.create({
  name: 'image', group: 'block', atom: true, draggable: true, selectable: true,
  addAttributes() {
    return {
      src: { default: null },
      alt: { default: '' },
      width: { default: null, parseHTML: el => parseInt(el.getAttribute('width')) || parseInt(el.style.width) || null },
      align: {
        default: 'center',
        parseHTML: el => {
          const s = el.style; const d = el.getAttribute('data-align'); if (d) return d;
          if (s.float === 'left') return 'wrapleft'; if (s.float === 'right') return 'wrapright';
          if (s.marginLeft === 'auto' && s.marginRight === 'auto') return 'center';
          if (s.marginLeft === 'auto') return 'right'; if (s.marginRight === 'auto') return 'left';
          return 'center';
        },
      },
      href: { default: null, parseHTML: el => el.parentElement && el.parentElement.tagName === 'A' ? el.parentElement.getAttribute('href') : null },
    };
  },
  parseHTML() { return [{ tag: 'img[src]' }]; },
  renderHTML({ node }) {
    const a = node.attrs;
    const img = ['img', { src: a.src, alt: a.alt || '', 'data-align': a.align, ...(a.width ? { width: String(a.width) } : {}),
      style: `${ALIGN[a.align] || ALIGN.center};${a.width ? `width:${a.width}px;` : ''}max-width:100%;height:auto;border:0` }];
    return a.href ? ['a', { href: a.href, style: (a.align || '').startsWith('wrap') ? '' : 'display:block' }, img] : img;
  },
  addCommands() {
    return {
      insertMailImage: attrs => ({ commands }) => commands.insertContent({ type: this.name, attrs }),
      setImageAttrs: attrs => ({ commands }) => commands.updateAttributes(this.name, attrs),
    };
  },
  addNodeView() {
    return ({ node, getPos, editor }) => {
      const dom = document.createElement('div');
      const img = document.createElement('img');
      const handle = document.createElement('span');
      const size = document.createElement('span');
      dom.className = 'mimg'; handle.className = 'mimg-h'; size.className = 'mimg-s';
      img.setAttribute('data-drag-handle', ''); img.draggable = true; handle.contentEditable = 'false';
      handle.title = 'Drag to resize';
      dom.append(img, handle, size);
      let cur = node;
      const paint = n => {
        cur = n; const a = n.attrs;
        img.src = a.src; img.alt = a.alt || '';
        dom.setAttribute('data-align', a.align || 'center');
        dom.style.width = a.width ? a.width + 'px' : '';
        dom.title = a.href ? 'Links to ' + a.href : '';
      };
      paint(node);
      handle.addEventListener('mousedown', e => {
        e.preventDefault(); e.stopPropagation();
        const startX = e.clientX, startW = img.getBoundingClientRect().width;
        const maxW = dom.parentElement ? dom.parentElement.clientWidth : 2000;
        const right = cur.attrs.align === 'right' || cur.attrs.align === 'wrapright';
        dom.classList.add('sizing');
        const move = ev => { const w = Math.round(Math.max(40, Math.min(maxW, startW + (right ? startX - ev.clientX : ev.clientX - startX)))); dom.style.width = w + 'px'; size.textContent = w + ' px'; };
        const up = () => {
          removeEventListener('mousemove', move); removeEventListener('mouseup', up); dom.classList.remove('sizing'); size.textContent = '';
          const w = parseInt(dom.style.width); const pos = typeof getPos === 'function' ? getPos() : null;
          if (pos != null && w && editor.isEditable) editor.chain().setNodeSelection(pos).updateAttributes('image', { width: w }).run();
        };
        addEventListener('mousemove', move); addEventListener('mouseup', up);
      });
      return {
        dom,
        update: n => { if (n.type.name !== 'image') return false; paint(n); return true; },
        selectNode: () => dom.classList.add('sel'),
        deselectNode: () => dom.classList.remove('sel'),
        stopEvent: e => e.target === handle,
        ignoreMutation: () => true,
      };
    };
  },
});

// Cell shading, header row styling and table borders on/off
const cellAttrs = {
  background: {
    default: null,
    parseHTML: el => el.style.backgroundColor || el.getAttribute('data-bg') || null,
    renderHTML: a => a.background ? { style: `background-color:${a.background}`, 'data-bg': a.background } : {},
  },
};
const Cell = TableCell.extend({ addAttributes() { return { ...this.parent?.(), ...cellAttrs }; } });
const Header = TableHeader.extend({ addAttributes() { return { ...this.parent?.(), ...cellAttrs }; } });
const MailTable = Table.extend({
  addAttributes() {
    return { ...this.parent?.(), borders: { default: 'all', parseHTML: el => el.getAttribute('data-borders') || 'all', renderHTML: a => ({ 'data-borders': a.borders || 'all' }) } };
  },
});

function createMailEditor({ element, content, editable = true, placeholder = 'Write the email here…', onUpdate, onSelection, onCommentClick, lite = false }) {
  const editor = new Editor({
    element, editable, content,
    editorProps: lite ? { transformPastedHTML: h => h.replace(/<img[^>]*>/gi, '').replace(/<\/?(table|tbody|thead|tr|colgroup|col)[^>]*>/gi, '').replace(/<(td|th)[^>]*>/gi, '<p>').replace(/<\/(td|th)>/gi, '</p>') } : {},
    extensions: [
      StarterKit.configure({ link: { openOnClick: false, autolink: true, HTMLAttributes: { target: '_blank', rel: 'noopener' } }, heading: { levels: [1, 2, 3, 4] } }),
      TextStyle, Color, BackgroundColor, FontFamily, FontSize,
      TextAlign.configure({ types: ['heading', 'paragraph'] }),
      Subscript, Superscript, Comment, BlockFormat, MailImage,
      TableKit.configure({ table: false, tableCell: false, tableHeader: false }), MailTable.configure({ resizable: true, allowTableNodeSelection: true }), Cell, Header,
      Placeholder.configure({ placeholder }), CharacterCount,
    ],
    onUpdate: ({ editor }) => onUpdate && onUpdate(editor),
    onSelectionUpdate: ({ editor }) => onSelection && onSelection(editor),
    onTransaction: ({ editor }) => onSelection && onSelection(editor),
  });
  if (onCommentClick) editor.view.dom.addEventListener('click', e => { const m = e.target.closest && e.target.closest('mark.cmt'); if (m) onCommentClick(m.getAttribute('data-c')); });
  return editor;
}

// Replace the whole document and start a fresh undo history (so Undo can't jump into another email)
function loadContent(editor, html) {
  editor.commands.setContent(html || '', { emitUpdate: false });
  editor.view.updateState(EditorState.create({ doc: editor.state.doc, plugins: editor.state.plugins }));
}
window.MailEditor = { createMailEditor, loadContent, Editor, TextSelection };
