// Turns openapi.yaml into the request schemas Fastify validates against.
//
// The schemas in the contract are compiled with Ajv (the JSON Schema validator
// Fastify itself uses). A request rule is therefore written in one place, the
// contract, and the mock cannot drift away from it.

import { readFileSync } from "node:fs";
import Ajv2020 from "ajv/dist/2020.js"; // OpenAPI 3.1 schemas are JSON Schema 2020-12
import addFormats from "ajv-formats"; // adds "date-time", "uuid", ...
import { parse } from "yaml";

export const SPEC_URL = new URL("../openapi.yaml", import.meta.url);

const HTTP_METHODS = ["get", "put", "post", "patch", "delete"];

const baseOptions = {
  allErrors: true, // report every invalid field, not only the first
  strict: false, // OpenAPI adds keywords (such as `example`) that JSON Schema does not know
};

// Bodies are JSON, so a value must already have the right type.
const bodyAjv = addFormats(new Ajv2020(baseOptions));

// Query strings and headers arrive as text, so "20" may be read as the integer
// 20, and a parameter's `default` is filled in when the parameter is absent.
const textAjv = addFormats(
  new Ajv2020({ ...baseOptions, coerceTypes: true, useDefaults: true }),
);

const FORMAT_MESSAGES = {
  "date-time": "must be an RFC 3339 date-time, e.g. 2026-12-04T09:30:00Z",
  uuid: "must be a UUID",
};

/**
 * Replaces every { $ref: "#/a/b" } with the object it points to, so each
 * schema is complete on its own. The contract has no circular references.
 */
function inlineRefs(node, root = node) {
  if (Array.isArray(node)) {
    return node.map((item) => inlineRefs(item, root));
  }
  if (node === null || typeof node !== "object") {
    return node;
  }
  if (typeof node.$ref === "string") {
    const target = node.$ref
      .replace(/^#\//, "")
      .split("/")
      .reduce((at, key) => at[key], root);
    return inlineRefs(target, root);
  }
  return Object.fromEntries(
    Object.entries(node).map(([key, value]) => [key, inlineRefs(value, root)]),
  );
}

/** One Ajv error -> the { field, message } shape the API returns in a 400. */
function toFieldError(error, label) {
  const { keyword, params, instancePath, message } = error;
  if (keyword === "required") {
    return { field: label(params.missingProperty), message: "is required" };
  }
  if (keyword === "additionalProperties") {
    return { field: params.additionalProperty, message: "is not allowed" };
  }
  // instancePath looks like "/customerId"; it is empty when the whole value is wrong.
  const field = label(instancePath.split("/")[1] ?? "body");
  if (keyword === "enum") {
    const allowed = params.allowedValues.join(", ");
    return { field, message: `must be one of: ${allowed}` };
  }
  if (keyword === "format") {
    return { field, message: FORMAT_MESSAGES[params.format] ?? message };
  }
  return { field, message };
}

/**
 * Ajv errors -> the [{ field, message }] list the API returns in a 400.
 * `label` turns a property name into the name the client used.
 */
export function toFieldErrors(ajvErrors, label = (name) => name) {
  // A field can break several rules at once; the first message is enough.
  const byField = new Map();
  for (const error of ajvErrors) {
    const fieldError = toFieldError(error, label);
    if (!byField.has(fieldError.field)) {
      byField.set(fieldError.field, fieldError);
    }
  }
  return [...byField.values()];
}

/**
 * Fastify calls this once per route and request part to turn a schema into a
 * validator. It replaces Fastify's default compiler, which would silently
 * drop unknown body fields and convert body values to the expected type.
 */
export function validatorCompiler({ schema, httpPart }) {
  return (httpPart === "body" ? bodyAjv : textAjv).compile(schema);
}

/** Builds one object schema from an operation's parameters in a location ("query" or "header"). */
function parametersSchema(parameters, location) {
  const properties = {};
  const required = [];
  for (const parameter of parameters) {
    if (parameter.in !== location) {
      continue;
    }
    // Node lower-cases header names, so the schema must use the same spelling.
    const name =
      location === "header" ? parameter.name.toLowerCase() : parameter.name;
    properties[name] = parameter.schema;
    if (parameter.required) {
      required.push(name);
    }
  }
  return { type: "object", properties, required };
}

/** The contract as a plain object, with every $ref replaced by what it points to. */
export function loadSpec(url = SPEC_URL) {
  return inlineRefs(parse(readFileSync(url, "utf8")));
}

/**
 * Reads the contract and returns, per operationId:
 * - `schema`: the request schemas, in the shape of Fastify's route `schema` option;
 * - `headerName`: maps a lower-cased header name back to the contract's spelling.
 *
 * Path parameters are left out on purpose: an order ID that is not a UUID is
 * an order that does not exist, which is a 404 and not a 400.
 */
export function loadContract(url = SPEC_URL) {
  const spec = loadSpec(url);
  const operations = {};

  for (const pathItem of Object.values(spec.paths)) {
    for (const method of HTTP_METHODS) {
      const operation = pathItem[method];
      if (!operation) {
        continue;
      }
      const parameters = [
        ...(pathItem.parameters ?? []),
        ...(operation.parameters ?? []),
      ];
      const headerNames = new Map(
        parameters
          .filter((parameter) => parameter.in === "header")
          .map((parameter) => [parameter.name.toLowerCase(), parameter.name]),
      );
      const bodySchema =
        operation.requestBody?.content["application/json"].schema;

      operations[operation.operationId] = {
        schema: {
          headers: parametersSchema(parameters, "header"),
          querystring: parametersSchema(parameters, "query"),
          ...(bodySchema && { body: bodySchema }),
        },
        headerName: (name) => headerNames.get(name) ?? name,
      };
    }
  }
  return operations;
}

export const contract = loadContract();
