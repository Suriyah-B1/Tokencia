export const JAVASCRIPT_QUERIES = {
  import: '(import_statement source: (string) @source)',
  exportSource: '(export_statement source: (string) @source)',
  require:
    '(call_expression function: (identifier) @function arguments: (arguments (string) @source))',
  dynamicImport: '(call_expression function: (import) arguments: (arguments (string) @source))',
  functionComponent: '(function_declaration name: (identifier) @symbol)',
  arrowComponent: '(variable_declarator name: (identifier) @symbol value: (arrow_function))',
  classComponent: '(class_declaration name: (identifier) @symbol)',
  classComponentTs: '(class_declaration name: (type_identifier) @symbol)',
  exportFunction:
    '(export_statement declaration: (function_declaration name: (identifier) @symbol))',
  exportVariable:
    '(export_statement declaration: (lexical_declaration (variable_declarator name: (identifier) @symbol)))',
  exportClass: '(export_statement declaration: (class_declaration name: (identifier) @symbol))',
  exportClassTs:
    '(export_statement declaration: (class_declaration name: (type_identifier) @symbol))',
  nativeMember:
    '(member_expression object: (identifier) @object property: (property_identifier) @property)',
  nativeCall:
    '(call_expression function: (identifier) @function arguments: (arguments (string) @module))',
  nativeMethodCall:
    '(call_expression function: (member_expression object: (identifier) @object property: (property_identifier) @property) arguments: (arguments (string) @module))',
  screen: '(jsx_opening_element name: (member_expression property: (property_identifier) @screen))',
  navigation: '(call_expression function: (identifier) @function)',
  nativeEventEmitter: '(new_expression constructor: (identifier) @constructor)',
} as const;

export const ALL_NODES_QUERY = '(_) @node';
