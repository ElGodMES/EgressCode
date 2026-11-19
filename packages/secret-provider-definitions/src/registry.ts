import { makeSecretProviderDefinitionRegistry } from "@egresscode/secret-provider-core/shared/definition";
import * as OnePassword from "@egresscode/secret-provider-onepassword/shared/definition";

export const builtInSecretProviderDefinitions = makeSecretProviderDefinitionRegistry([
  OnePassword.definition,
]);
