/**
 * `@justybase/netezza-driver/metadata` — catalog/DDL helpers only.
 *
 * Exposes the metadata reader plus the interfaces it returns and the DDL
 * builders it uses, so a tool that only inspects a schema does not import the
 * connection, pool or decoder modules.
 */

export { NzMetadata } from './metadata/NzMetadata';
export type {
    NzTableInfo,
    NzViewInfo,
    NzProcedureInfo,
    NzColumnInfo,
    NzDetailedColumnInfo,
    NzTableKeyInfo,
    NzSequenceInfo,
    NzFunctionInfo,
    NzSynonymInfo,
    NzConstraintInfo,
    NzDistributionKeyInfo,
    NzOrganizeKeyInfo,
    NzObjectDetailInfo,
    NzObjectInfo,
    NzPrincipalInfo,
    NzQueryHistoryInfo,
    NzDdlBatchResult,
} from './metadata/NzMetadata';
export {
    buildTableDdl,
    buildViewDdl,
    buildProcedureDdl,
    buildExternalTableDdl,
    buildSynonymDdl,
    quoteIdentifier,
    reconstructExternalLayout,
    isExternalLayoutZoneCount,
    externalOptions,
} from './metadata/ddl';
export type {
    DdlColumn,
    DdlKey,
    DdlProcedure,
    DdlExternalColumn,
    ExternalOptionKind,
    ExternalOption,
} from './metadata/ddl';
