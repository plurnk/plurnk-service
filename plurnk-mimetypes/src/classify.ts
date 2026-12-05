// Pure registry-free half of {§mimetype-content}; Mimetypes.classify()
// applies installed handler declarations first. Re-exported from @plurnk/plurnk-contracts.
export {
    classifyMimetype,
    classifyWithHandler,
    type MimeClassification,
} from "@plurnk/plurnk-contracts";
