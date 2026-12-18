/**
 * The dynamic-import entry point for {@link LazyCodeEditor}.
 *
 * `React.lazy` resolves a module's default export as the component to render,
 * and passing a ref *through* it to a `forwardRef` component is awkward to type.
 * This thin wrapper takes the ref as an ordinary `innerRef` prop instead, so the
 * boundary stays a plain function component and the imperative
 * `CodeEditorHandle` still reaches the caller.
 *
 * Importing this module is what pulls in CodeMirror and the language grammars —
 * that is the whole point: nothing references it statically.
 */
import React from 'react';
import CodeEditor, { type CodeEditorHandle, type CodeEditorProps } from '../CodeEditor';

const CodeEditorLazyEntry: React.FC<CodeEditorProps & { innerRef?: React.Ref<CodeEditorHandle> }> = ({
  innerRef,
  ...props
}) => <CodeEditor ref={innerRef} {...props} />;

export default CodeEditorLazyEntry;
